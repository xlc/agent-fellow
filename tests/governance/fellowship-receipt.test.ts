import { expect, test } from "bun:test"
import { AccountId } from "@polkadot-api/substrate-bindings"
import { fromHex, toHex } from "../../src/chain/rpc.ts"
import { fellowshipReceipt } from "../../src/governance/fellowship-receipt.ts"
import type { RuntimeEvent } from "../../src/governance/history.ts"
import {
  callIdentity,
  type ReferendumCandidate,
} from "../../src/governance/referenda.ts"

const account = "1682A5hxfiS1Kn1jrUnMYv14T9EuEnsgnBbujGfYbeEbSK3w"
function event(type: string, name: string, value?: unknown) {
  return { type, value: { type: name, value } }
}
const outer = event("System", "ExtrinsicSuccess")
const proxy = event("Proxy", "ProxyExecuted", { result: { success: true } })
const vote = event("FellowshipCollective", "Voted", {
  who: account,
  poll: 703,
  vote: { type: "Aye", value: 1 },
})

const signal = AbortSignal.timeout(30000)
function unexpected(): never {
  throw new Error("Unexpected storage read")
}
function voteReceipt(events: RuntimeEvent[], who = account) {
  return fellowshipReceipt(
    events,
    { kind: "vote", account: who, index: 703, vote: "aye" },
    unexpected,
    signal,
  )
}

test("attributes a single recorded vote to the matching account in either address format", async () => {
  for (const expected of [account, toHex(AccountId().enc(account))]) {
    expect(await voteReceipt([vote, proxy, outer], expected)).toEqual({
      outer: "ok",
      proxy: "ok",
      operation: { kind: "vote", account: expected, index: 703, vote: "aye" },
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
  const call =
    "0x3f030c9b3e6a2fd9858cb1b14ebd3187f4418b40d7a1696e9562fd5db42e1343931e0100"
  const { hash, length } = callIdentity(call)
  const poll: ReferendumCandidate = {
    index: 703,
    track: 11,
    origin: "0x3e09",
    enactment: { kind: "after", blocks: 100 },
    call: { kind: "inline", bytes: call },
  }
  const expected = {
    kind: "submit",
    callHash: hash,
    length,
    track: 11,
    origin: poll.origin,
    enactment: poll.enactment,
  } as const
  const submitted = event("FellowshipReferenda", "Submitted", {
    index: 703,
    track: 11,
    proposal: { type: "Inline", value: fromHex(call) },
  })
  const storage = async () => ({
    preimage: unexpected,
    referendum: async (index: number) => {
      expect(index).toBe(703)
      return poll
    },
  })
  const events = [submitted, proxy, outer]
  expect(
    await fellowshipReceipt(events, expected, storage, signal),
  ).toMatchObject({ operation: expected, referendum: 703 })
  const other = event("FellowshipReferenda", "Submitted", {
    index: 703,
    track: 11,
    proposal: { type: "Inline", value: fromHex("0x0103") },
  })
  expect(
    (
      await fellowshipReceipt(
        [other, proxy, outer],
        expected,
        unexpected,
        signal,
      )
    ).operation,
  ).toBeNull()
  events[0] = event("FellowshipReferenda", "Submitted", {
    index: 703,
    track: 11,
    proposal: { type: "Lookup", value: { hash, len: length } },
  })
  poll.call = { kind: "lookup", hash, length }
  expect(
    (await fellowshipReceipt(events, expected, storage, signal)).operation,
  ).toEqual(expected)
  poll.enactment = { kind: "after", blocks: 42 }
  expect(
    (await fellowshipReceipt(events, expected, storage, signal)).operation,
  ).not.toEqual(expected)
  expect(
    (await fellowshipReceipt([submitted, outer], expected, unexpected, signal))
      .proxy,
  ).toBeNull()
  expect(
    (
      await fellowshipReceipt(
        [...events, submitted],
        expected,
        unexpected,
        signal,
      )
    ).referendum,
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
