import { abortable } from "../chain/rpc.ts"
import type { Config } from "../config.ts"
import type { DatabaseConnection } from "../db/connection.ts"
import {
  type SubmissionClient,
  submitGovernanceStep,
} from "../governance/executor.ts"
import {
  type GovernanceView,
  nextGovernanceStep,
} from "../governance/proposals.ts"
import type { Operation } from "../governance/reconcile.ts"
import { type ApprovedProposal, callIdentity } from "../governance/referenda.ts"
import {
  hasActiveGovernanceAttempt,
  selectPoll,
} from "./governance-attempts.ts"
import {
  eligiblePause,
  type PauseEvidence,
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
    inline: boolean
    canNotePreimage: boolean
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
      inline: view.inline,
      canNotePreimage: view.canNotePreimage,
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
  let operation: Operation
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
      operation = {
        kind: "vote",
        index: step.index,
        account: plan.proxyFor,
        vote: step.vote,
      }
      break
    default: {
      const { hash: callHash, length } = callIdentity(proposal.call)
      operation =
        step.kind === "submit"
          ? {
              kind: "submit",
              callHash,
              length,
              track: proposal.track,
              origin: proposal.origin,
              enactment: proposal.enactment,
            }
          : { kind: "note-preimage", callHash, length }
    }
  }
  recordPauseDecision(core, claim, "pending", step)
  return submitGovernanceStep(
    core,
    config,
    session,
    claim,
    operation,
    target,
    signal,
    () => view.current(),
  )
}
