import { Database } from "bun:sqlite"
import assert from "node:assert/strict"
import { parseArgs } from "node:util"
import { getDynamicBuilder, getLookupFn } from "@polkadot-api/metadata-builders"
import {
  decAnyMetadata,
  Storage,
  unifyMetadata,
} from "@polkadot-api/substrate-bindings"
import { createClient } from "@polkadot-api/substrate-client"
import { getWsProvider } from "@polkadot-api/ws-provider"
import { evaluateIssuance } from "../checks/total-issuance/index.ts"
import { bytes, fromHex, hash } from "../src/chain/rpc.ts"
import type { Hex } from "../src/chain/source.ts"
import { assetHubGenesis } from "../src/runtime/frame-migrations.ts"
import { type CheckOutcome, checkOutcomeSchema } from "../src/types.ts"

/** Independent full scan of the same block after the live timing window closes. */
export async function verifyIssuance(
  endpoint: string,
  block: Hex,
  expected?: Extract<CheckOutcome, { kind: "evaluated" }>,
  signal = AbortSignal.timeout(180000),
  checkpoint?: Database,
) {
  const client = createClient(getWsProvider(endpoint))
  try {
    assert.equal(
      await client.request("chainSpec_v1_genesisHash", [], signal),
      assetHubGenesis,
    )
    const encoded = bytes(
      await client.request("state_getMetadata", [block], signal),
    )
    const metadata = unifyMetadata(decAnyMetadata(fromHex(encoded)))
    const builder = getDynamicBuilder(getLookupFn(metadata))
    const entry = (pallet: string, name: string) => {
      const storage = metadata.pallets.find(
        (entry) => entry.name === pallet,
      )?.storage
      assert(storage, `Missing storage for ${pallet}`)
      const { value, fallback } = builder.buildStorage(pallet, name)
      return { value, fallback, prefix: Storage(storage.prefix)(name).enc() }
    }
    const account = entry("System", "Account")
    const issuance = entry("Balances", "TotalIssuance")
    const raw = await client.request<Hex | null>(
      "state_getStorage",
      [issuance.prefix, block],
      signal,
    )
    const reported = raw === null ? issuance.fallback : issuance.value.dec(raw)
    assert.equal(typeof reported, "bigint")
    // This standalone audit only accepts Asset Hub genesis. The block hash pins the state and codec.
    checkpoint?.run(`CREATE TABLE IF NOT EXISTS issuance_scan (
      block TEXT PRIMARY KEY, cursor TEXT NOT NULL, rows INTEGER NOT NULL,
      free TEXT NOT NULL, reserved TEXT NOT NULL) STRICT`)
    const saved = checkpoint
      ?.query<
        { cursor: Hex; rows: number; free: string; reserved: string },
        [string]
      >(
        "SELECT cursor, rows, free, reserved FROM issuance_scan WHERE block = ?",
      )
      .get(block)
    let last = saved?.cursor ?? null
    assert(last === null || last.startsWith(account.prefix))
    let rows = saved?.rows ?? 0
    let free = BigInt(saved?.free ?? 0)
    let reserved = BigInt(saved?.reserved ?? 0)
    const save =
      checkpoint?.prepare(`INSERT INTO issuance_scan (block, cursor, rows, free, reserved)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT (block) DO UPDATE SET
      cursor = excluded.cursor, rows = excluded.rows, free = excluded.free, reserved = excluded.reserved
      WHERE excluded.rows > issuance_scan.rows`)
    for (;;) {
      const keys: Hex[] = await client.request(
        "state_getKeysPaged",
        [account.prefix, 1000, last, block],
        signal,
      )
      assert(Array.isArray(keys))
      if (!keys.length) break
      for (const key of keys) {
        assert(key.startsWith(account.prefix) && key > (last ?? ""))
        last = key
      }
      const pages = await client.request<
        { block: Hex; changes: [Hex, Hex | null][] }[]
      >("state_queryStorageAt", [keys, block], signal)
      const [page] = pages
      assert(pages.length === 1 && page?.block === block)
      const remaining = new Set(keys)
      for (const [key, value] of page.changes) {
        assert(value !== null && remaining.delete(key))
        const { data } = account.value.dec(value)
        free += data.free
        reserved += data.reserved
        rows++
      }
      assert.equal(remaining.size, 0)
      save?.run(block, last, rows, String(free), String(reserved))
      if (
        expected === undefined &&
        (rows === keys.length || rows % 100000 === 0)
      )
        console.error(JSON.stringify({ phase: "scan-progress", block, rows }))
    }
    const total = free + reserved
    const outcome = evaluateIssuance(reported, total)
    if (expected !== undefined) {
      assert.equal(outcome.status, expected.status)
      assert.deepEqual(outcome.details, expected.details)
    }
    console.log(
      JSON.stringify({
        phase: expected === undefined ? "scanned" : "verified",
        block,
        rows,
        free: String(free),
        reserved: String(reserved),
        reported: String(reported),
        difference: outcome.details.signedDifferencePlancks,
        tolerancePlancks: outcome.details.tolerancePlancks,
        status: outcome.status,
      }),
    )
  } finally {
    client.destroy()
  }
}

if (import.meta.main) {
  const {
    positionals: [endpoint, block, expectedJson],
    values,
  } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: { checkpoint: { type: "string" } },
  })
  assert(
    endpoint && block,
    "Provide an Asset Hub endpoint and block hash, optionally followed by the evaluated outcome as JSON",
  )
  const expected =
    expectedJson === undefined
      ? undefined
      : checkOutcomeSchema.parse(JSON.parse(expectedJson))
  if (expected !== undefined && expected.kind !== "evaluated") {
    throw new Error("Expected an evaluated issuance outcome")
  }
  const checkpoint = values.checkpoint
    ? new Database(values.checkpoint)
    : undefined
  try {
    await verifyIssuance(
      endpoint,
      hash(block),
      expected,
      AbortSignal.timeout(900000),
      checkpoint,
    )
  } finally {
    checkpoint?.close()
  }
}
