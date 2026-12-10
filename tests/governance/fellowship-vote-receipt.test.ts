import { expect, test } from "bun:test"
import { AccountId } from "@polkadot-api/substrate-bindings"
import { toHex } from "../../src/chain/rpc.ts"
import { fellowshipVoteReceipt } from "../../src/governance/fellowship-vote-receipt.ts"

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

test("attributes a single recorded vote to the matching account in either address format", () => {
  for (const expected of [account, toHex(AccountId().enc(account))]) {
    expect(fellowshipVoteReceipt([vote, proxy, outer], expected)).toEqual({
      outer: "ok",
      proxy: "ok",
      operation: { kind: "vote", account: expected, index: 703, vote: "aye" },
      referendum: null,
    })
  }
  expect(
    fellowshipVoteReceipt([vote, proxy, outer], `0x${"00".repeat(32)}`)
      .operation,
  ).toBeNull()
})

test("keeps ambiguous events unresolved and distinguishes inner and outer errors", () => {
  expect(
    fellowshipVoteReceipt([outer, proxy, vote, vote], account).operation,
  ).toBeNull()
  expect(
    fellowshipVoteReceipt([outer, proxy, proxy, vote], account).proxy,
  ).toBeNull()
  const failed = event("System", "ExtrinsicFailed")
  expect(fellowshipVoteReceipt([outer, failed], account).outer).toBeNull()
  expect(fellowshipVoteReceipt([failed], account).outer).toBe("failed")
  expect(
    fellowshipVoteReceipt(
      [outer, event("Proxy", "ProxyExecuted", { result: { success: false } })],
      account,
    ).proxy,
  ).toBe("failed")
  expect(
    fellowshipVoteReceipt(
      [outer, event("Proxy", "ProxyExecuted", { result: {} })],
      account,
    ).proxy,
  ).toBeNull()
})
