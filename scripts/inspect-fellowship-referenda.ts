import assert from "node:assert/strict"
import { createClient } from "@polkadot-api/substrate-client"
import { getWsProvider } from "@polkadot-api/ws-provider"
import {
  type FellowshipView,
  fellowshipReferenda,
} from "../src/governance/fellowship-referenda.ts"
import { finalizedBlocks } from "../src/governance/history.ts"

const [endpoint, ...rest] = process.argv.slice(2)
const height = rest[0] === "--proxy" ? undefined : rest.shift()
const [mode, owner, delegate] = rest
assert(
  endpoint &&
    (rest.length === 0 ||
      (rest.length === 3 && mode === "--proxy" && owner && delegate)),
  "Usage: bun scripts/inspect-fellowship-referenda.ts <endpoint> [finalized-height] [--proxy <owner> <delegate>]",
)
const client = createClient(getWsProvider(endpoint))
const signal = AbortSignal.timeout(30000)
try {
  const history = await finalizedBlocks(client, signal)
  const number = height === undefined ? history.tip.number : Number(height)
  const block = await history.hashAt(number, signal)
  assert(block, "Requested finalized height is unavailable")
  const view = await fellowshipReferenda(client, block, signal)
  const details =
    owner && delegate
      ? { owner, delegate, ...(await view.delegation(owner, delegate, signal)) }
      : { ongoing: await ongoingPolls(view, signal) }
  console.log(
    JSON.stringify({ genesis: view.genesis, block, number, ...details }),
  )
} finally {
  client.destroy()
}

async function ongoingPolls(view: FellowshipView, signal: AbortSignal) {
  const ongoing = []
  for await (const page of view.pages(signal)) {
    if (page.kind === "complete") return ongoing
    for (const poll of page.rows) {
      if (poll.call.kind === "inline") ongoing.push(poll)
      else {
        const preimage = await view.preimage(poll.call, signal)
        ongoing.push({ ...poll, preimageAvailable: preimage !== null })
      }
    }
  }
  throw new Error("Fellowship referendum scan ended without a complete page")
}
