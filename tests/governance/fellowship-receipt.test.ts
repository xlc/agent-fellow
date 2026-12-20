import { expect, test } from "bun:test"
import { AccountId } from "@polkadot-api/substrate-bindings"
import type { RuntimeEvent } from "../../src/chain/events.ts"
import { fromHex, toHex } from "../../src/chain/rpc.ts"
import { fellowshipReceipt } from "../../src/governance/fellowship-receipt.ts"
import {
  callIdentity,
  type ReferendumCandidate,
} from "../../src/governance/referenda.ts"
import { retention, voter } from "./fixtures.ts"

const { index } = retention
function event(type: string, name: string, value?: unknown) {
  return { type, value: { type: name, value } }
}
const outer = event("System", "ExtrinsicSuccess")
const proxy = event("Proxy", "ProxyExecuted", { result: { success: true } })
const vote = event("FellowshipCollective", "Voted", {
  who: voter,
  poll: index,
  vote: { type: "Aye", value: 1 },
})

const signal = AbortSignal.timeout(30000)
function unexpected(): never {
  throw new Error("Unexpected storage read")
}
function voteReceipt(events: RuntimeEvent[], who = voter) {
  return fellowshipReceipt(
    events,
    { kind: "vote", account: who, index, vote: "aye" },
    unexpected,
    signal,
  )
}

test("attributes a single recorded vote to the matching account in either address format", async () => {
  for (const expected of [voter, toHex(AccountId().enc(voter))]) {
    expect(await voteReceipt([vote, proxy, outer], expected)).toEqual({
      outer: "ok",
      proxy: "ok",
      operation: { kind: "vote", account: expected, index, vote: "aye" },
      referendum: null,
    })
  }
  expect(
    (await voteReceipt([vote, proxy, outer], `0x${"00".repeat(32)}`)).operation,
  ).toBeNull()
})

test("keeps ambiguous events unresolved and distinguishes inner and outer errors", async () => {
  expect((await voteReceipt([outer, proxy, vote, vote])).operation).toBeNull()
  expect((await voteReceipt([outer, proxy, proxy, vote])).proxy).toBeNull()
  const failed = event("System", "ExtrinsicFailed")
  expect((await voteReceipt([outer, failed])).outer).toBeNull()
  expect((await voteReceipt([failed])).outer).toBe("failed")
  expect(
    (
      await voteReceipt([
        outer,
        event("Proxy", "ProxyExecuted", { result: { success: false } }),
      ])
    ).proxy,
  ).toBe("failed")
  expect(
    (
      await voteReceipt([
        outer,
        event("Proxy", "ProxyExecuted", { result: {} }),
      ])
    ).proxy,
  ).toBeNull()
})

test("submission recovery reads the emitted poll at inclusion for its complete proposal terms", async () => {
  const { track, origin, enactment, call } = retention
  const { hash, length } = callIdentity(call)
  const poll: ReferendumCandidate = {
    index,
    track,
    origin,
    enactment,
    call: { kind: "inline", bytes: call },
  }
  const expected = {
    kind: "submit",
    callHash: hash,
    length,
    track,
    origin,
    enactment,
  } as const
  const submission = (proposal: unknown) =>
    event("FellowshipReferenda", "Submitted", { index, track, proposal })
  const submitted = submission({ type: "Inline", value: fromHex(call) })
  const storage = async () => ({
    preimage: unexpected,
    referendum: async (requested: number) => {
      expect(requested).toBe(index)
      return poll
    },
  })
  const receipt = (events: RuntimeEvent[], read = storage) =>
    fellowshipReceipt(events, expected, read, signal)
  expect(await receipt([submitted, proxy, outer])).toMatchObject({
    operation: expected,
    referendum: index,
  })
  const other = submission({ type: "Inline", value: fromHex("0x0103") })
  expect(
    (await receipt([other, proxy, outer], unexpected)).operation,
  ).toBeNull()
  const lookup = submission({ type: "Lookup", value: { hash, len: length } })
  const events = [lookup, proxy, outer]
  poll.call = { kind: "lookup", hash, length }
  expect((await receipt(events)).operation).toEqual(expected)
  poll.enactment = { kind: "after", blocks: 42 }
  expect((await receipt(events)).operation).not.toEqual(expected)
  expect((await receipt([submitted, outer], unexpected)).proxy).toBeNull()
  expect(
    (await receipt([...events, submitted], unexpected)).referendum,
  ).toBeNull()
})

test("preimage recovery requires a unique noted hash and verified stored bytes at inclusion", async () => {
  const call = "0x0102",
    { hash, length } = callIdentity(call)
  const expected = { kind: "note-preimage", callHash: hash, length } as const
  const note = event("Preimage", "Noted", { hash })
  const events = [note, proxy, outer]
  let present = true
  const storage = async () => ({
    referendum: unexpected,
    preimage: async (id: ReturnType<typeof callIdentity>) => {
      expect(id).toEqual({ hash, length })
      return present ? call : null
    },
  })
  expect(
    (await fellowshipReceipt(events, expected, storage, signal)).operation,
  ).toEqual(expected)
  present = false
  expect(
    (await fellowshipReceipt(events, expected, storage, signal)).operation,
  ).toBeNull()
  expect(
    (await fellowshipReceipt([...events, note], expected, unexpected, signal))
      .operation,
  ).toBeNull()
  expect(
    (
      await fellowshipReceipt(
        events,
        { ...expected, callHash: callIdentity("0x0103").hash },
        unexpected,
        signal,
      )
    ).operation,
  ).toBeNull()
})
