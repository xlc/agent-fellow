import assert from "node:assert/strict"
import { createClient } from "@polkadot-api/substrate-client"
import { getWsProvider } from "@polkadot-api/ws-provider"
import { fellowshipReferenda } from "../src/governance/fellowship-referenda.ts"
import { finalizedBlocks } from "../src/governance/history.ts"

const [endpoint, height] = process.argv.slice(2)
assert(
  endpoint,
  "Provide a Collectives WebSocket endpoint and optional finalized height",
)
const client = createClient(getWsProvider(endpoint))
const signal = AbortSignal.timeout(30000)
try {
  const history = await finalizedBlocks(client, signal)
  const number = height === undefined ? history.tip.number : Number(height)
  const block = await history.hashAt(number, signal)
  assert(block, "Requested finalized height is unavailable")
  const view = await fellowshipReferenda(client, block, signal)
  const ongoing = []
  for await (const page of view.pages(signal)) {
    if (page.kind === "ongoing") {
      for (const poll of page.rows) {
        if (poll.call.kind === "inline") ongoing.push(poll)
        else {
          const preimage = await view.preimage(poll.call, signal)
          ongoing.push({ ...poll, preimageAvailable: preimage !== null })
        }
      }
    } else
      console.log(
        JSON.stringify({
          genesis: view.genesis,
          block: page.blockHash,
          number,
          ongoing,
        }),
      )
  }
} finally {
  client.destroy()
}
