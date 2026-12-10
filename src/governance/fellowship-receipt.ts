import { AccountId } from "@polkadot-api/substrate-bindings"
import { z } from "zod"
import { hash, toHex } from "../chain/rpc.ts"
import { hashSchema } from "../types.ts"
import { type FellowshipView, fellowshipCall } from "./fellowship-referenda.ts"
import type { RuntimeEvent } from "./history.ts"
import type { EventReceipt, Operation } from "./reconcile.ts"
import { referendumCallIdentity } from "./referenda.ts"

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

const submitted = z.object({
  index: z.int().nonnegative(),
  track: z.int().nonnegative(),
  proposal: fellowshipCall,
})
const noted = z.object({ hash: hashSchema })

export async function fellowshipReceipt(
  events: RuntimeEvent[],
  expected: Operation,
  storage: () => Promise<Pick<FellowshipView, "preimage" | "referendum">>,
  signal: AbortSignal,
): Promise<EventReceipt> {
  function single(pallet: string, ...names: string[]) {
    const matches = events.filter(
      (event) => event.type === pallet && names.includes(event.value.type),
    )
    return matches.length === 1 ? matches[0]?.value : undefined
  }
  const terminal = single("System", "ExtrinsicSuccess", "ExtrinsicFailed")
  const proxy = proxyExecuted.safeParse(single("Proxy", "ProxyExecuted")?.value)
  const receipt: EventReceipt = {
    outer: terminal
      ? terminal.type === "ExtrinsicSuccess"
        ? "ok"
        : "failed"
      : null,
    proxy: proxy.success ? (proxy.data.result.success ? "ok" : "failed") : null,
    operation: null,
    referendum: null,
  }
  if (receipt.outer !== "ok" || receipt.proxy !== "ok") return receipt

  switch (expected.kind) {
    case "vote": {
      const vote = voted.safeParse(
        single("FellowshipCollective", "Voted")?.value,
      )
      if (
        vote.success &&
        accountId(vote.data.who) === accountId(expected.account)
      )
        receipt.operation = {
          kind: "vote",
          account: expected.account,
          index: vote.data.poll,
          vote: vote.data.vote.type === "Aye" ? "aye" : "nay",
        }
      break
    }
    case "note-preimage": {
      const event = noted.safeParse(single("Preimage", "Noted")?.value)
      if (!event.success || event.data.hash !== expected.callHash) break
      // PreimageFor verifies the stored bytes against both hash and length.
      const view = await storage()
      if (
        (await view.preimage(
          { hash: event.data.hash, length: expected.length },
          signal,
        )) !== null
      )
        receipt.operation = expected
      break
    }
    case "submit": {
      const event = submitted.safeParse(
        single("FellowshipReferenda", "Submitted")?.value,
      )
      if (!event.success || event.data.track !== expected.track) break
      const emitted = referendumCallIdentity(event.data.proposal)
      if (
        emitted.hash !== expected.callHash ||
        emitted.length !== expected.length
      )
        break
      // The event identifies the new poll. Its record supplies the origin and enactment.
      const view = await storage()
      const poll = await view.referendum(event.data.index, signal)
      if (!poll || poll.track !== event.data.track) break
      const call = referendumCallIdentity(poll.call)
      receipt.operation = {
        kind: "submit",
        callHash: call.hash,
        length: call.length,
        track: poll.track,
        origin: poll.origin,
        enactment: poll.enactment,
      }
      receipt.referendum = event.data.index
      break
    }
  }
  return receipt
}
