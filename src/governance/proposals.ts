import { abortable, bytes } from "../chain/rpc.ts"
import type { Hex } from "../chain/source.ts"
import type { Operation } from "./reconcile.ts"
import {
  type ApprovedProposal,
  type CallIdentity,
  callIdentity,
  type ReferendaView,
  selectReferendum,
} from "./referenda.ts"

type Vote = "aye" | "nay"
type Poll =
  | { kind: "closed" | "replaced" }
  | {
      kind: "ongoing"
      votable: boolean
      needsDecisionDeposit: boolean
      vote: Vote | null
    }

/** Reads belong to the view's pinned block. A failed read rejects; null means verified absence. */
export type GovernanceView = ReferendaView & {
  preimage(call: CallIdentity, signal: AbortSignal): Promise<Hex | null>
  /** Verify the poll at this exact index against the approved terms and read the proxied account's vote. */
  poll(
    index: number,
    proposal: ApprovedProposal,
    account: string,
    signal: AbortSignal,
  ): Promise<Poll>
}

/** How the verified proxy can submit this exact call after checking its encoded size and destination. */
export type ProposalSubmission =
  | "inline"
  | "existing-preimage"
  | "note-preimage"
  | null

type Permissions = {
  allowProposal: boolean
  vote: Vote | null
  submission: ProposalSubmission
  account: string
}

export type PreparationRequest =
  | {
      operation: Extract<Operation, { kind: "submit" }>
      representation: "inline" | "lookup"
    }
  | { operation: Exclude<Operation, { kind: "submit" }> }

type Decision =
  | { kind: "wait"; reason: "differing-heads" | "vote-only" }
  | {
      kind: "blocked"
      reason:
        | "ambiguous"
        | "preimage-mismatch"
        | "operator-preimage"
        | "submission-not-permitted"
        | "opposite-vote"
        | "not-votable"
      needsDecisionDeposit?: boolean
    }
  | {
      kind: "prepare"
      request: PreparationRequest
      needsDecisionDeposit?: boolean
    }
  | { kind: "selected"; index: number }
  | {
      kind: "finished"
      index: number
      reason: "closed" | "replaced" | "reuse" | "already-voted"
      needsDecisionDeposit?: boolean
    }

async function proposalStep(
  proposal: ApprovedProposal,
  submission: ProposalSubmission,
  best: GovernanceView,
  finalized: GovernanceView,
  signal: AbortSignal,
): Promise<Decision> {
  if (submission === null)
    return { kind: "blocked", reason: "submission-not-permitted" }
  const identity = callIdentity(proposal.call)
  const { hash: callHash, length } = identity
  if (submission !== "inline") {
    const call = bytes(proposal.call)
    const read = async (view: GovernanceView) => {
      const value = await abortable(view.preimage(identity, signal), signal)
      return value === null ? null : bytes(value)
    }
    const [current, settled] = await Promise.all([read(best), read(finalized)])
    signal.throwIfAborted()
    if (
      (current !== null && current !== call) ||
      (settled !== null && settled !== call)
    )
      return { kind: "blocked", reason: "preimage-mismatch" }
    if (current !== settled) return { kind: "wait", reason: "differing-heads" }
    if (current === null)
      return submission === "note-preimage"
        ? {
            kind: "prepare",
            request: { operation: { kind: "note-preimage", callHash, length } },
          }
        : { kind: "blocked", reason: "operator-preimage" }
  }
  const { track, origin, enactment } = proposal
  return {
    kind: "prepare",
    request: {
      representation: submission === "inline" ? "inline" : "lookup",
      operation: { kind: "submit", callHash, length, track, origin, enactment },
    },
  }
}

/** Persist a selected index before proceeding. Each subsequent step reads that same poll. */
export async function nextGovernanceStep(
  proposal: ApprovedProposal,
  permissions: Permissions,
  selected: number | null,
  best: GovernanceView,
  finalized: GovernanceView,
  signal: AbortSignal,
): Promise<Decision> {
  signal.throwIfAborted()
  if (
    best.genesis !== proposal.genesis ||
    finalized.genesis !== proposal.genesis
  )
    throw new Error("Governance view belongs to a different chain")
  if (selected === null) {
    const decision = await selectReferendum(
      proposal,
      best,
      finalized,
      permissions.allowProposal,
      signal,
    )
    signal.throwIfAborted()
    switch (decision.kind) {
      case "prepare-proposal":
        return proposalStep(
          proposal,
          permissions.submission,
          best,
          finalized,
          signal,
        )
      case "reuse":
        return { kind: "selected", index: decision.index }
      default:
        return decision
    }
  }
  const read = (view: GovernanceView) =>
    abortable(
      view.poll(selected, proposal, permissions.account, signal),
      signal,
    )
  const [current, settled] = await Promise.all([read(best), read(finalized)])
  signal.throwIfAborted()
  if (settled.kind !== "ongoing")
    return { kind: "finished", index: selected, reason: settled.kind }
  if (current.kind !== "ongoing" || current.vote !== settled.vote)
    return { kind: "wait", reason: "differing-heads" }
  if (current.needsDecisionDeposit !== settled.needsDecisionDeposit)
    return { kind: "wait", reason: "differing-heads" }
  const needsDecisionDeposit = settled.needsDecisionDeposit
  const vote = permissions.vote
  if (vote === null)
    return {
      kind: "finished",
      index: selected,
      reason: "reuse",
      needsDecisionDeposit,
    }
  if (settled.vote === vote)
    return {
      kind: "finished",
      index: selected,
      reason: "already-voted",
      needsDecisionDeposit,
    }
  if (settled.vote !== null)
    return { kind: "blocked", reason: "opposite-vote", needsDecisionDeposit }
  if (current.votable !== settled.votable)
    return { kind: "wait", reason: "differing-heads" }
  if (!settled.votable)
    return { kind: "blocked", reason: "not-votable", needsDecisionDeposit }
  return {
    kind: "prepare",
    request: {
      operation: {
        kind: "vote",
        index: selected,
        account: permissions.account,
        vote,
      },
    },
    needsDecisionDeposit,
  }
}
