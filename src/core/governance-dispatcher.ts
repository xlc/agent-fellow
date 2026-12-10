import { setTimeout as sleep } from "node:timers/promises"
import { createClient } from "@polkadot-api/substrate-client"
import { getWsProvider } from "@polkadot-api/ws-provider"
import { abortable } from "../chain/rpc.ts"
import type { Hex } from "../chain/source.ts"
import type { Config } from "../config.ts"
import type { DatabaseConnection } from "../db/connection.ts"
import {
  type PreparationRequest,
  type SubmissionClient,
  submitGovernanceStep,
} from "../governance/executor.ts"
import { finalizedBlocks } from "../governance/history.ts"
import {
  type GovernanceView,
  nextGovernanceStep,
  type ProposalSubmission,
} from "../governance/proposals.ts"
import {
  type FinalizedHistory,
  reconcileSubmission,
  type SubmissionEvidence,
} from "../governance/reconcile.ts"
import { type ApprovedProposal, callIdentity } from "../governance/referenda.ts"
import { createLogger } from "../logger.ts"
import {
  discardUnsignedAttempts,
  hasActiveGovernanceAttempt,
  outstandingSubmissions,
  selectPoll,
  settleGovernanceAttempt,
} from "./governance-attempts.ts"
import {
  eligiblePause,
  type PauseEvidence,
  readyPauseClaims,
  recordPauseDecision,
} from "./pause-plans.ts"
import type { MonitorReadiness } from "./protocol.ts"

type OwnerPlan = NonNullable<ReturnType<typeof eligiblePause>>
export type VerifiedTarget = SubmissionClient & {
  /** Resolve the owner's builder and permissions against this target's pinned runtimes. */
  inspect(
    plan: OwnerPlan,
    signal: AbortSignal,
  ): Promise<{
    proposal: ApprovedProposal
    best: GovernanceView
    finalized: GovernanceView
    submission: ProposalSubmission
    current(): boolean
  }>
}

/** Advance at most one durable step. Later steps start with fresh source and target reads. */
export async function advancePause(
  core: DatabaseConnection,
  config: Config,
  session: MonitorReadiness,
  claim: PauseEvidence,
  target: VerifiedTarget,
  signal: AbortSignal,
) {
  signal.throwIfAborted()
  const eligible = () => eligiblePause(core, config, session, claim)
  const plan = eligible()
  if (
    config.dryRun ||
    !plan?.proxyFor ||
    plan.action.targetGenesis !== target.genesis
  )
    return
  if (hasActiveGovernanceAttempt(core, claim.actionId)) return
  const view = await abortable(target.inspect(plan, signal), signal)
  const { proposal } = view
  if (proposal.genesis !== target.genesis || proposal.track !== plan.track)
    throw new Error("Approved proposal differs from the owner target or track")
  const step = await nextGovernanceStep(
    proposal,
    {
      allowProposal: plan.action.propose,
      vote: plan.action.vote ?? null,
      account: plan.proxyFor,
      submission: view.submission,
    },
    plan.referendumIndex,
    view.best,
    view.finalized,
    signal,
  )
  signal.throwIfAborted()
  if (!view.current() || eligible()?.referendumIndex !== plan.referendumIndex)
    return
  if (hasActiveGovernanceAttempt(core, claim.actionId)) return
  let request: PreparationRequest
  switch (step.kind) {
    case "selected":
      selectPoll(core, claim.actionId, step.index)
      return
    case "finished":
      recordPauseDecision(core, claim, "done", step)
      return
    case "blocked":
    case "wait":
      recordPauseDecision(
        core,
        claim,
        step.kind === "wait" ? "pending" : "blocked",
        step,
      )
      return
    case "vote":
      request = {
        operation: {
          kind: "vote",
          index: step.index,
          account: plan.proxyFor,
          vote: step.vote,
        },
      }
      break
    default: {
      const { hash: callHash, length } = callIdentity(proposal.call)
      request =
        step.kind === "submit"
          ? {
              representation: step.representation,
              operation: {
                kind: "submit",
                callHash,
                length,
                track: proposal.track,
                origin: proposal.origin,
                enactment: proposal.enactment,
              },
            }
          : { operation: { kind: "note-preimage", callHash, length } }
    }
  }
  recordPauseDecision(core, claim, "pending", step)
  return submitGovernanceStep(
    core,
    config,
    session,
    claim,
    request,
    target,
    signal,
    () => view.current(),
  )
}

export type GovernanceTarget = VerifiedTarget & {
  /** Open finalized history on the original chain without a signer or a live source session. */
  history(
    evidence: SubmissionEvidence,
    signal: AbortSignal,
  ): Promise<FinalizedHistory>
}

type Work = {
  claim: PauseEvidence
  session: MonitorReadiness
  target: GovernanceTarget
}

/** Keep target I/O outside monitor receipt and notification delivery. */
export class GovernanceDispatcher {
  private readonly targets = new Map<Hex, GovernanceTarget>()
  private readonly latest = new Map<Hex, Work[]>()

  constructor(
    private readonly core: DatabaseConnection,
    private readonly config: Config,
    targets: readonly GovernanceTarget[],
  ) {
    for (const target of targets) {
      if (this.targets.has(target.genesis))
        throw new Error("Duplicate governance adapter")
      this.targets.set(target.genesis, target)
    }
  }

  ready(session: MonitorReadiness, sequence: number) {
    const work: Work[] = []
    for (const { claim, targetGenesis } of readyPauseClaims(
      this.core,
      this.config,
      session,
      sequence,
    )) {
      if (this.config.dryRun) {
        recordPauseDecision(this.core, claim, "dry-run", null)
        continue
      }
      const target = this.targets.get(targetGenesis)
      if (target) work.push({ claim, session, target })
      else
        recordPauseDecision(this.core, claim, "blocked", {
          reason: "no-verified-runtime-adapter",
        })
    }
    this.latest.set(session.genesis, work)
  }

  async run(signal: AbortSignal) {
    discardUnsignedAttempts(this.core)
    const stop = new AbortController()
    const running = AbortSignal.any([signal, stop.signal])
    // New signed attempts can only come from a registered adapter. On restart,
    // the original chain may still be configured solely for reading history.
    const pending = new Set(
      outstandingSubmissions(this.core).map(({ signed }) => signed.genesis),
    )
    const workers = [...this.targets.values()].map((target) =>
      this.follow(target, running),
    )
    for (const chain of this.config.chains) {
      if (pending.has(chain.genesis) && !this.targets.has(chain.genesis))
        workers.push(this.recoverOnly(chain, running))
    }
    try {
      await Promise.all(workers)
    } finally {
      stop.abort()
      await Promise.allSettled(workers)
    }
  }

  private async recoverOnly(
    chain: Config["chains"][number],
    signal: AbortSignal,
  ) {
    const client = createClient(getWsProvider(chain.rpc))
    try {
      await this.follow(
        {
          genesis: chain.genesis,
          history: (_evidence, deadline) => finalizedBlocks(client, deadline),
        },
        signal,
      )
    } finally {
      client.destroy()
    }
  }

  private async follow(
    target: Pick<GovernanceTarget, "genesis" | "history">,
    shutdown: AbortSignal,
  ) {
    const chain = this.config.chains.find(
      (chain) => chain.genesis === target.genesis,
    )
    const deadline = () =>
      AbortSignal.any([
        shutdown,
        AbortSignal.timeout(chain?.connectionTimeoutMs ?? 10000),
      ])
    const log = createLogger().child({
      genesis: target.genesis,
      role: "governance",
    })
    while (!shutdown.aborted) {
      const pending = outstandingSubmissions(this.core).filter(
        (attempt) => attempt.signed.genesis === target.genesis,
      )
      if (!this.targets.has(target.genesis) && pending.length === 0) return
      for (const attempt of pending) {
        const signal = deadline()
        try {
          const history = await abortable(
            target.history(attempt.signed, signal),
            signal,
          )
          const settlement = await reconcileSubmission(
            attempt.signed,
            history,
            signal,
          )
          signal.throwIfAborted()
          settleGovernanceAttempt(this.core, attempt.id, settlement)
        } catch {
          if (shutdown.aborted) return
          log.warn({ attemptId: attempt.id }, "Governance history unavailable")
        }
      }
      for (const list of this.latest.values()) {
        for (const work of list) {
          if (work.target !== target) continue
          try {
            await advancePause(
              this.core,
              this.config,
              work.session,
              work.claim,
              work.target,
              deadline(),
            )
          } catch {
            if (shutdown.aborted) return
            log.warn(
              { actionId: work.claim.actionId },
              "Governance step unavailable",
            )
          }
        }
      }
      await sleep(chain?.retry.initialDelayMs ?? 500, undefined, {
        signal: shutdown,
      }).catch((error) => {
        if (!shutdown.aborted) throw error
      })
    }
  }
}
