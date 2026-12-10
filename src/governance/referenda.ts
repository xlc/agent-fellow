import { Blake2256 } from "@polkadot-api/substrate-bindings"
import { abortable, bytes, fromHex, hash, toHex } from "../chain/rpc.ts"
import { ChainError, type Hex } from "../chain/source.ts"

export type CallIdentity = { hash: Hex; length: number }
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
  pages(signal: AbortSignal): AsyncIterable<Page>
}
type Selection =
  | { kind: "reuse"; index: number }
  | { kind: "prepare-proposal" }
  | { kind: "wait"; reason: "differing-heads" | "vote-only" }
  | { kind: "blocked"; reason: "ambiguous" }

export function callIdentity(call: Hex): CallIdentity {
  const encoded = fromHex(bytes(call))
  if (encoded.length < 2)
    throw new ChainError("incomplete", "Call is missing its pallet or variant")
  return { hash: toHex(Blake2256(encoded)), length: encoded.length }
}

export function referendumCallIdentity(
  call: ReferendumCandidate["call"],
): CallIdentity {
  return call.kind === "inline"
    ? callIdentity(call.bytes)
    : { hash: call.hash, length: call.length }
}

export function matchProposal(proposal: ApprovedProposal) {
  const call = callIdentity(proposal.call)
  const origin = bytes(proposal.origin)
  return (row: ReferendumCandidate) => {
    if (row.track !== proposal.track || bytes(row.origin) !== origin)
      return false
    if (
      row.enactment.kind !== proposal.enactment.kind ||
      row.enactment.blocks !== proposal.enactment.blocks
    )
      return false
    const id = referendumCallIdentity(row.call)
    return hash(id.hash) === call.hash && id.length === call.length
  }
}

async function equivalent(
  proposal: ApprovedProposal,
  matchesTerms: ReturnType<typeof matchProposal>,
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
  for await (const page of view.pages(signal)) {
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
    for (const row of page.rows) if (matchesTerms(row)) matches.add(row.index)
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
  const matchesTerms = matchProposal(proposal)
  const scan = (view: ReferendaView) =>
    abortable(equivalent(proposal, matchesTerms, view, signal), signal)
  const current = await scan(best)
  const settled = await scan(finalized)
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
