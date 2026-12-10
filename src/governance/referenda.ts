import { Blake2256 } from "@polkadot-api/substrate-bindings"
import { bytes, fromHex, toHex } from "../chain/rpc.ts"
import { ChainError, type Hex } from "../chain/source.ts"

type CallIdentity = { hash: Hex; length: number }
type Enactment = { kind: "at" | "after"; blocks: number }
type ReferendumTerms = {
  track: number
  /** SCALE encoding of the governance runtime's enactment origin. */
  origin: Hex
  enactment: Enactment
}
export type ApprovedProposal = ReferendumTerms & { genesis: Hex; call: Hex }
export type ReferendumCandidate = ReferendumTerms & {
  index: number
  call: { kind: "inline"; bytes: Hex } | ({ kind: "lookup" } & CallIdentity)
}
type Page =
  | { kind: "ongoing"; rows: readonly ReferendumCandidate[] }
  | { kind: "complete"; blockHash: Hex }
export type ReferendaView = {
  genesis: Hex
  blockHash: Hex
  pages: AsyncIterable<Page>
}
type Selection =
  | { kind: "reuse"; index: number }
  | { kind: "prepare-proposal" }
  | { kind: "wait"; reason: "differing-heads" | "vote-only" }
  | { kind: "blocked"; reason: "ambiguous" }

function callIdentity(call: Hex): CallIdentity {
  const encoded = fromHex(bytes(call))
  return { hash: toHex(Blake2256(encoded)), length: encoded.length }
}

async function equivalent(
  proposal: ApprovedProposal,
  call: CallIdentity,
  view: ReferendaView,
  signal: AbortSignal,
) {
  signal.throwIfAborted()
  if (view.genesis !== proposal.genesis)
    throw new ChainError(
      "genesis-mismatch",
      "Referendum lookup belongs to a different chain",
    )
  const matches = new Set<number>()
  let complete = false
  for await (const page of view.pages) {
    signal.throwIfAborted()
    if (complete)
      throw new ChainError(
        "incomplete",
        "Referendum lookup continued after completion",
      )
    if (page.kind === "complete") {
      if (page.blockHash !== view.blockHash)
        throw new ChainError(
          "incomplete",
          "Referendum scan completed at another block",
        )
      complete = true
      continue
    }
    for (const row of page.rows) {
      if (row.track !== proposal.track || row.origin !== proposal.origin)
        continue
      if (
        row.enactment.kind !== proposal.enactment.kind ||
        row.enactment.blocks !== proposal.enactment.blocks
      )
        continue
      const identity =
        row.call.kind === "inline" ? callIdentity(row.call.bytes) : row.call
      if (identity.hash === call.hash && identity.length === call.length)
        matches.add(row.index)
    }
  }
  signal.throwIfAborted()
  if (!complete)
    throw new ChainError(
      "incomplete",
      "Referendum scan ended before completion",
    )
  return matches
}

/** Only matching, complete best and finalized lookups can select or create a referendum. */
export async function selectReferendum(
  proposal: ApprovedProposal,
  best: ReferendaView,
  finalized: ReferendaView,
  allowProposal: boolean,
  signal: AbortSignal,
): Promise<Selection> {
  const call = callIdentity(proposal.call)
  const current = await equivalent(proposal, call, best, signal)
  const settled = await equivalent(proposal, call, finalized, signal)
  if (current.size > 1 || settled.size > 1)
    return { kind: "blocked", reason: "ambiguous" }
  const [index] = current
  if (index !== undefined && settled.has(index)) return { kind: "reuse", index }
  if (current.size || settled.size)
    return { kind: "wait", reason: "differing-heads" }
  return allowProposal
    ? { kind: "prepare-proposal" }
    : { kind: "wait", reason: "vote-only" }
}
