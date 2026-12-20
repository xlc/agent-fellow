import assert from "node:assert/strict"
import { cpSync, mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Storage } from "@polkadot-api/substrate-bindings"
import { createClient } from "@polkadot-api/substrate-client"
import { getWsProvider } from "@polkadot-api/ws-provider"
import { assetHubGenesis as genesis } from "../src/chain/polkadot-genesis.ts"
import { bytes, fromHex, toHex } from "../src/chain/rpc.ts"
import { monitorConfig, validateConfig } from "../src/config.ts"
import { ProtocolError } from "../src/core/protocol.ts"
import { handleResult } from "../src/core/rules.ts"
import { runMonitorSession } from "../src/core/supervisor.ts"
import {
  type DatabaseConnection,
  readDatabaseSnapshot,
} from "../src/db/connection.ts"
import {
  latestMonitorReceipt,
  openCoreDatabase,
  recordMonitorFinality,
} from "../src/db/core-repository.ts"
import { readMonitorPosition } from "../src/db/state-repository.ts"
import type { MonitorPosition } from "../src/db/state-types.ts"
import { polkadotMonitoringConfig } from "../src/operator/polkadot-config.ts"

const [, , rpc, mode, count = "30"] = process.argv
const reserve = "native-reserve-obligations-covered"
const delegation = "delegated-staking-hold-coverage"
const workloads = new Map([
  ["baseline", []],
  ["reserve", [reserve]],
  ["delegation", [delegation]],
  ["both", [reserve, delegation]],
])
const checks = workloads.get(mode ?? "")
const blocks = Number(count)
if (!rpc || !checks || !Number.isSafeInteger(blocks) || blocks < 1)
  throw new Error(
    "Usage: bun scripts/measure-monitor.ts <asset-hub-ws> <baseline|reserve|delegation|both> [blocks]",
  )

function sample(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b)
  return {
    count: sorted.length,
    median: sorted[Math.ceil(sorted.length / 2) - 1],
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
    max: sorted.at(-1),
  }
}

const input = polkadotMonitoringConfig()
const assetHub = input.chains.find((chain) => chain.genesis === genesis)
const group = assetHub?.monitor?.invariants?.[0]
assert(assetHub && group)
assetHub.rpc = rpc
// Preserve the watch set used in the December 15 capacity trial.
group.checks = [
  ...group.checks.filter(({ id }) => id !== "account-existence-references"),
  ...checks.map((id) => ({ id })),
]

function workload(directory: string) {
  const config = validateConfig(
    { ...input, chains: [assetHub], knownIssues: [], dataDirectory: directory },
    join(import.meta.dir, ".."),
  )
  const chain = config.chains[0]
  assert(chain)
  return { config, monitor: monitorConfig(config, chain) }
}
const entry = join(import.meta.dir, "../src/monitor/main.ts")

// Read after shutdown so the independent RPC does not affect the timings.
async function verifyCheckpoint(
  endpoint: string,
  path: string,
  block: MonitorPosition["block"],
) {
  const signal = AbortSignal.timeout(30000)
  const client = createClient(getWsProvider(endpoint))
  try {
    const hash = await client.request(
      "chain_getBlockHash",
      [block.number],
      signal,
    )
    assert.equal(hash, block.hash, "Sample ended on a replaced branch")
    const key = bytes(Storage("Balances")("TotalIssuance").enc())
    const remote = await client.request(
      "state_getStorage",
      [key, block.hash],
      signal,
    )
    const row = readDatabaseSnapshot(path, (db) =>
      db
        .query<{ value: Uint8Array }, [Uint8Array]>(
          "SELECT value FROM raw_storage WHERE generation=(SELECT generation FROM monitor_checkpoint) AND trie=x'' AND key=?",
        )
        .get(fromHex(key)),
    )
    assert(row)
    assert.equal(
      toHex(row.value),
      remote,
      "Checkpoint issuance disagrees with pinned state",
    )
  } finally {
    client.destroy()
  }
}

function checkpoint(core: DatabaseConnection, path: string) {
  const position = readMonitorPosition(path, genesis)
  assert(position)
  assert.deepEqual(latestMonitorReceipt(core, genesis), position)
  const state = readDatabaseSnapshot(path, (db) =>
    db
      .query(`SELECT finalized,
    (SELECT count(*) FROM raw_storage WHERE generation=monitor_checkpoint.generation) AS rows,
    (SELECT count(*) FROM result_outbox) AS pending,
    (SELECT count(*) FROM sync_events) AS syncEvents FROM monitor_checkpoint`)
      .get(),
  )
  assert(state)
  return { position, state }
}

async function run(
  directory: string,
  target: number,
  previous?: ReturnType<typeof checkpoint>,
) {
  const { config, monitor } = workload(directory)
  const { statePath } = monitor
  using core = openCoreDatabase(join(directory, "agent.sqlite"))
  const phase = previous ? "warm-restore" : "cold"
  const report = (fields: object) =>
    console.log(JSON.stringify({ mode, phase, ...fields }))
  if (previous) assert.deepEqual(checkpoint(core, statePath), previous)
  const stop = new AbortController()
  const start = performance.now()
  const elapsed = () => Math.round(performance.now() - start)
  const durations: number[] = []
  const ages: number[] = []
  let sequence = 0
  let last: number | undefined
  const signal = AbortSignal.any([
    stop.signal,
    AbortSignal.timeout(360_000 + target * 10_000),
  ])
  function session(disconnected?: number) {
    let ready = false
    let began: number | undefined
    let firstCommit: number | undefined
    return runMonitorSession(entry, genesis, monitor, signal, {
      record(frame) {
        handleResult(core, config, frame)
        if (frame.kind !== "result") return
        if (frame.outcome.kind !== "evaluated")
          throw new Error(`${frame.checkId}: ${JSON.stringify(frame.outcome)}`)
        if (frame.sequence === sequence) return
        sequence = frame.sequence
        firstCommit ??= elapsed()
        if (ready) ages.push(Date.now() - frame.observedAt)
      },
      status(frame) {
        if (frame.kind === "evaluation" && ready) {
          if (frame.phase === "started") began = performance.now()
          else if (began !== undefined) {
            durations.push(performance.now() - began)
            began = undefined
          }
        }
        if (frame.kind !== "health" || frame.state.kind !== "ready") return
        recordMonitorFinality(core, genesis, frame.state)
        if (!ready) {
          ready = true
          const firstReady = elapsed()
          const readyHeight = frame.state.block.number
          report({
            at: new Date().toISOString(),
            firstCommit,
            firstReady,
            readyHeight,
          })
          if (disconnected !== undefined)
            report({
              reconnectMs: firstReady - disconnected,
              from: last,
              to: readyHeight,
            })
        }
        last = frame.state.block.number
        if (ages.length >= target) stop.abort()
      },
    })
  }
  try {
    await session()
  } catch (error) {
    const closed =
      error instanceof ProtocolError && error.reason === "session-closed"
    if (!closed || last === undefined) throw error
    await session(elapsed())
  }
  assert(stop.signal.aborted, "Timed out before enough ready blocks")
  const durationMs = elapsed()
  const result = checkpoint(core, statePath)
  assert.equal(result.position.block.number, last)
  if (previous) assert(result.position.sequence > previous.position.sequence)
  await verifyCheckpoint(monitor.rpc, statePath, result.position.block)
  report({
    last,
    elapsed: durationMs,
    evaluationMs: sample(durations),
    firstReceiptAgeMs: sample(ages),
    ...result,
    bytes: statSync(statePath).size,
  })
  return result
}

const root = mkdtempSync(join(tmpdir(), "fellow-monitor-"))
const original = join(root, "original")
const restored = join(root, "restored")
try {
  const before = await run(original, blocks)
  cpSync(original, restored, {
    recursive: true,
    errorOnExist: true,
    force: false,
  })
  await run(restored, 2, before)
} finally {
  rmSync(root, { recursive: true, force: true })
}
