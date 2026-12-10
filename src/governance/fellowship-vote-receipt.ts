import { AccountId } from "@polkadot-api/substrate-bindings"
import { z } from "zod"
import { hash, toHex } from "../chain/rpc.ts"
import type { RuntimeEvent } from "./history.ts"
import type { EventReceipt } from "./reconcile.ts"

const voted = z.object({
  who: z.string(),
  poll: z.int().nonnegative(),
  vote: z.object({ type: z.enum(["Aye", "Nay"]) }),
})
const proxyExecuted = z.object({ result: z.object({ success: z.boolean() }) })

function accountId(account: string) {
  return account.startsWith("0x")
    ? hash(account)
    : toHex(AccountId().enc(account))
}

export function fellowshipVoteReceipt(
  events: RuntimeEvent[],
  account: string,
): EventReceipt {
  function single(pallet: string, ...names: string[]) {
    const matches = events.filter(
      (event) => event.type === pallet && names.includes(event.value.type),
    )
    return matches.length === 1 ? matches[0]?.value : undefined
  }
  const terminal = single("System", "ExtrinsicSuccess", "ExtrinsicFailed")
  const proxy = proxyExecuted.safeParse(single("Proxy", "ProxyExecuted")?.value)
  const vote = voted.safeParse(single("FellowshipCollective", "Voted")?.value)
  return {
    outer: terminal
      ? terminal.type === "ExtrinsicSuccess"
        ? "ok"
        : "failed"
      : null,
    proxy: proxy.success ? (proxy.data.result.success ? "ok" : "failed") : null,
    operation:
      vote.success && accountId(vote.data.who) === accountId(account)
        ? {
            kind: "vote",
            account,
            index: vote.data.poll,
            vote: vote.data.vote.type === "Aye" ? "aye" : "nay",
          }
        : null,
    referendum: null,
  }
}
