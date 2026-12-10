import assert from "node:assert/strict"
import { getDynamicBuilder, getLookupFn } from "@polkadot-api/metadata-builders"
import {
  decAnyMetadata,
  Storage,
  unifyMetadata,
} from "@polkadot-api/substrate-bindings"
import { createClient } from "@polkadot-api/substrate-client"
import { getWsProvider } from "@polkadot-api/ws-provider"
import { bytes, fromHex, hash } from "../src/chain/rpc.ts"
import type { Hex } from "../src/chain/source.ts"
import { assetHubGenesis } from "../src/runtime/frame-migrations.ts"

/** Independent full scan of the same block after the live timing window closes. */
export async function verifyIssuance(
  endpoint: string,
  block: Hex,
  expected?: string,
  signal = AbortSignal.timeout(180000),
) {
  const client = createClient(getWsProvider(endpoint))
  try {
    assert.equal(
      await client.request("chainSpec_v1_genesisHash", [], signal),
      assetHubGenesis,
    )
    const metadata = bytes(
      await client.request("state_getMetadata", [block], signal),
    )
    const builder = getDynamicBuilder(
      getLookupFn(unifyMetadata(decAnyMetadata(fromHex(metadata)))),
    )
    const account = builder.buildStorage("System", "Account").value
    const prefix = Storage("System")("Account").enc()
    const issuance = await client.request<Hex | null>(
      "state_getStorage",
      [Storage("Balances")("TotalIssuance").enc(), block],
      signal,
    )
    const reported =
      issuance === null
        ? 0n
        : builder.buildStorage("Balances", "TotalIssuance").value.dec(issuance)
    assert.equal(typeof reported, "bigint")
    let free = 0n,
      reserved = 0n,
      rows = 0
    let last: Hex | null = null
    for (;;) {
      const keys: Hex[] = await client.request(
        "state_getKeysPaged",
        [prefix, 1000, last, block],
        signal,
      )
      if (!keys.length) break
      for (const key of keys) {
        assert(key.startsWith(prefix) && key > (last ?? ""))
        last = key
      }
      const [page] = await client.request<
        { block: Hex; changes: [Hex, Hex | null][] }[]
      >("state_queryStorageAt", [keys, block], signal)
      assert(page && page.block === block)
      const remaining = new Set(keys)
      assert.equal(remaining.size, keys.length)
      for (const [key, value] of page.changes) {
        assert(
          value !== null && key.startsWith(prefix) && remaining.delete(key),
        )
        const { data } = account.dec(value)
        free += data.free
        reserved += data.reserved
        rows++
      }
      assert.equal(remaining.size, 0)
      if (
        expected === undefined &&
        (rows === keys.length || rows % 100000 === 0)
      )
        console.error(JSON.stringify({ phase: "scan-progress", block, rows }))
    }
    const total = free + reserved
    if (expected !== undefined)
      assert.equal(
        expected,
        `Unverified issuance relation: reported=${reported}, free+reserved=${total}, difference=${reported - total}`,
      )
    console.log(
      JSON.stringify({
        phase: expected === undefined ? "scanned" : "verified",
        block,
        rows,
        free: String(free),
        reserved: String(reserved),
        reported: String(reported),
        difference: String(reported - total),
      }),
    )
  } finally {
    client.destroy()
  }
}

if (import.meta.main) {
  const [endpoint, block, expected] = process.argv.slice(2)
  assert(
    endpoint && block,
    "Provide an Asset Hub endpoint and block hash, optionally followed by the monitor diagnostic",
  )
  await verifyIssuance(
    endpoint,
    hash(block),
    expected,
    AbortSignal.timeout(900000),
  )
}
