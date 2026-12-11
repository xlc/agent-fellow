import { expect, test } from "bun:test"
import { Blake2256 } from "@polkadot-api/substrate-bindings"
import { toHex } from "../../src/chain/rpc.ts"
import {
  type ApprovedProposal,
  type ReferendaView,
  type ReferendumCandidate,
  selectReferendum,
} from "../../src/governance/referenda.ts"

const proposal = {
  genesis: "0x01",
  call: "0xab01",
  origin: "0x08",
  track: 7,
  enactment: { kind: "after", blocks: 3 },
} as const satisfies ApprovedProposal
const inline = {
  ...proposal,
  index: 0,
  call: { kind: "inline", bytes: proposal.call },
} as const
const lookup = {
  ...inline,
  call: {
    kind: "lookup",
    hash: toHex(Blake2256(Uint8Array.of(0xab, 1))),
    length: 2,
  },
} as const
function view(rows: ReferendumCandidate[], complete = true): ReferendaView {
  return {
    genesis: proposal.genesis,
    blockHash: "0x10",
    async *pages() {
      yield { kind: "ongoing" as const, rows }
      if (complete)
        yield { kind: "complete" as const, blockHash: "0x10" as const }
    },
  }
}
test("only one equivalent ongoing referendum agreed at best and finality is reused", async () => {
  const signal = AbortSignal.timeout(5000)
  const other = [
    { ...lookup, track: 4 },
    { ...lookup, origin: "0x01" as const },
    { ...lookup, enactment: { kind: "at" as const, blocks: 3 } },
    { ...lookup, enactment: { kind: "after" as const, blocks: 4 } },
    { ...lookup, call: { ...lookup.call, length: 1 } },
    { ...inline, call: { ...inline.call, bytes: "0xab02" as const } },
  ]
  expect(
    await selectReferendum(
      proposal,
      view([...other, inline]),
      view([lookup]),
      false,
      signal,
    ),
  ).toEqual({ kind: "reuse", index: 0 })
  expect(
    await selectReferendum(proposal, view(other), view([]), true, signal),
  ).toEqual({ kind: "prepare-proposal" })
  expect(
    await selectReferendum(proposal, view(other), view([]), false, signal),
  ).toEqual({ kind: "wait", reason: "vote-only" })
  expect(
    await selectReferendum(
      proposal,
      view([inline]),
      view([{ ...lookup, index: 2 }]),
      true,
      signal,
    ),
  ).toEqual({ kind: "wait", reason: "differing-heads" })
  expect(
    await selectReferendum(
      proposal,
      view([inline, { ...inline, index: 2 }]),
      view([lookup]),
      true,
      signal,
    ),
  ).toEqual({ kind: "blocked", reason: "ambiguous" })
})
test("incomplete, wrong-chain, and canceled scans cannot authorize creation", async () => {
  const signal = AbortSignal.timeout(5000)
  await expect(
    selectReferendum(
      { ...proposal, call: "0xab0" },
      view([]),
      view([]),
      true,
      signal,
    ),
  ).rejects.toThrowErrorMatchingSnapshot()
  await expect(
    selectReferendum(
      proposal,
      { ...view([]), blockHash: "0x11" },
      view([]),
      true,
      signal,
    ),
  ).rejects.toThrowErrorMatchingSnapshot()
  await expect(
    selectReferendum(proposal, view([]), view([], false), true, signal),
  ).rejects.toThrowErrorMatchingSnapshot()
  await expect(
    selectReferendum(
      proposal,
      { ...view([]), genesis: "0x02" },
      view([]),
      true,
      signal,
    ),
  ).rejects.toThrowErrorMatchingSnapshot()
  await expect(
    selectReferendum(proposal, view([]), view([]), true, AbortSignal.abort()),
  ).rejects.toThrow()
})

test("a deadline interrupts a blocked page read before it can select a proposal", async () => {
  const stop = new AbortController()
  const unblock = Promise.withResolvers<void>()
  const stalled: ReferendaView = {
    ...view([]),
    async *pages(signal) {
      expect(signal).toBe(stop.signal)
      await unblock.promise
      yield { kind: "complete", blockHash: "0x10" }
    },
  }
  const decision = selectReferendum(
    proposal,
    stalled,
    view([]),
    true,
    stop.signal,
  )
  stop.abort()
  try {
    await expect(decision).rejects.toMatchObject({ kind: "cancelled" })
  } finally {
    unblock.resolve()
  }
})
