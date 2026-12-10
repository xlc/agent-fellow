import { stdout } from "node:process"
import { setTimeout as sleep } from "node:timers/promises"
import { createClient } from "@polkadot-api/substrate-client"
import { getWsProvider } from "@polkadot-api/ws-provider"
import { abortable } from "../chain/rpc.ts"
import type { Hex } from "../chain/source.ts"
import type { Config } from "../config.ts"
import type { DatabaseConnection } from "../db/connection.ts"
import {
  encodeUnsignedExtrinsic,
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
import type { ApprovedProposal } from "../governance/referenda.ts"
import { createLogger } from "../logger.ts"
import {
  discardUnsignedAttempts,
  hasActiveGovernanceAttempt,
  outstandingSubmissions,
  selectPoll,
  settleGovernanceAttempt,
} from "./governance-attempts.ts"
import {
  eligibleOperation,
  eligiblePause,
  type PauseEvidence,
  readyPauseClaims,
  recordPauseDecision,
} from "./pause-plans.ts"
import type { MonitorReadiness } from "./protocol.ts"

type OwnerPlan = NonNullable<ReturnType<typeof eligiblePause>>
function writeUnsignedTransaction(line: string) {
  return new Promise<void>((resolve, reject) => {
    stdout.write(line, (error) => (error ? reject(error) : resolve()))
  })
}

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

/** Advance at most one step. Later steps start with fresh source and target reads. */
export async function advancePause(
  core: DatabaseConnection,
  config: Config,
  session: MonitorReadiness,
  claim: PauseEvidence,
  target: VerifiedTarget,
  signal: AbortSignal,
  write = writeUnsignedTransaction,
) {
  signal.throwIfAborted()
  const eligible = () => eligiblePause(core, config, session, claim)
  const plan = eligible()
  if (!plan || plan.action.targetGenesis !== target.genesis) return
  if (!plan.proxyFor) {
    recordPauseDecision(core, claim, "blocked", {
      reason: "missing-proxy-account",
    })
    return
  }
  if (!config.dryRun && !target.signing) {
    recordPauseDecision(core, claim, "blocked", {
      reason: "no-signing-adapter",
    })
    return
  }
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
  switch (step.kind) {
    case "selected":
      selectPoll(core, claim.actionId, step.index)
      return
    case "finished":
      recordPauseDecision(core, claim, "done", step)
      return
    case "blocked":
    case "wait":
      if (step.kind === "wait" && plan.previewedExtrinsic) return
      recordPauseDecision(
        core,
        claim,
        step.kind === "wait" ? "pending" : "blocked",
        step,
      )
      return
    case "prepare":
      break
  }
  if (config.dryRun) {
    const operation = step.request.operation
    const authorized = () =>
      eligibleOperation(core, config, session, claim, operation)
    const context = authorized()?.target
    if (!context) return
    const call = await abortable(
      target.prepareCall(step.request, context, view.best.blockHash, signal),
      signal,
    )
    signal.throwIfAborted()
    if (!view.current() || hasActiveGovernanceAttempt(core, claim.actionId))
      return
    const current = authorized()
    if (!current) return
    const unsignedExtrinsic = encodeUnsignedExtrinsic(call)
    if (current.previewedExtrinsic === unsignedExtrinsic) return
    const preview = {
      kind: "unsigned-governance-transaction",
      actionId: claim.actionId,
      evidence: claim.evidence,
      targetGenesis: target.genesis,
      targetBlock: view.best.blockHash,
      proxyFor: current.target.proxyFor,
      operation,
      callData: call.callData,
      unsignedExtrinsic,
    }
    await write(`${JSON.stringify(preview)}\n`)
    recordPauseDecision(core, claim, "dry-run", preview)
    return
  }
  recordPauseDecision(core, claim, "pending", step)
  return submitGovernanceStep(
    core,
    config,
    session,
    claim,
    step.request,
    target,
    { blockHash: view.best.blockHash, current: () => view.current() },
    signal,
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
    const write = (line: string) =>
      abortable(writeUnsignedTransaction(line), shutdown)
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
              write,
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
