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
import { readDatabaseSnapshot } from "../src/db/connection.ts"
import {
  latestMonitorReceipt,
  openCoreDatabase,
  recordMonitorFinality,
} from "../src/db/core-repository.ts"
import { readMonitorPosition } from "../src/db/state-repository.ts"
import { assetHubStarter } from "../src/operator/starter.ts"
import type { Hex } from "../src/types.ts"

const [, , rpc, mode, count = "30"] = process.argv
const reserve = "native-reserve-obligations-covered"
const delegation = "delegated-staking-hold-coverage"
const workloads = new Map([
  ["starter", []],
  ["reserve", [reserve]],
  ["delegation", [delegation]],
  ["both", [reserve, delegation]],
])
const checks = workloads.get(mode ?? "")
const blocks = Number(count)
if (!rpc || !checks || !Number.isSafeInteger(blocks) || blocks < 1)
  throw new Error(
    "Usage: bun scripts/measure-monitor.ts <asset-hub-ws> <starter|reserve|delegation|both> [blocks]",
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

const input = assetHubStarter({ rpc })
const group = input.chains[0]?.monitor?.invariants?.[0]
assert(group)
for (const id of checks) group.checks.push({ id })

function workload(directory: string) {
  const config = validateConfig(
    { ...input, dataDirectory: directory },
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
  block: { hash: Hex; number: number },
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

function snapshot(path: string) {
  return readDatabaseSnapshot(path, (db) =>
    db
      .query(`SELECT finalized,
    (SELECT count(*) FROM raw_storage WHERE generation=monitor_checkpoint.generation) AS rows,
    (SELECT count(*) FROM result_outbox) AS pending,
    (SELECT count(*) FROM sync_events) AS syncEvents FROM monitor_checkpoint`)
      .get(),
  )
}

async function run(directory: string, phase: string, target: number) {
  const { config, monitor } = workload(directory)
  const { statePath } = monitor
  const core = openCoreDatabase(join(directory, "agent.sqlite"))
  const stop = new AbortController()
  const start = performance.now()
  const elapsed = () => Math.round(performance.now() - start)
  const durations: number[] = []
  const ages: number[] = []
  let began: number | undefined
  let firstReady: number | undefined
  let sequence = 0
  let last = 0
  let firstCommit: number | undefined
  let disconnected: number | undefined
  const signal = AbortSignal.any([
    stop.signal,
    AbortSignal.timeout(360_000 + target * 10_000),
  ])
  const session = () =>
    runMonitorSession(entry, genesis, monitor, signal, {
      record(frame) {
        handleResult(core, config, frame)
        if (frame.kind !== "result") return
        if (frame.outcome.kind !== "evaluated")
          throw new Error(`${frame.checkId}: ${JSON.stringify(frame.outcome)}`)
        if (frame.sequence === sequence) return
        sequence = frame.sequence
        firstCommit ??= elapsed()
        if (firstReady !== undefined) {
          ages.push(Date.now() - frame.observedAt)
        }
      },
      status(frame) {
        if (frame.kind === "evaluation" && firstReady !== undefined) {
          if (frame.phase === "started") began = performance.now()
          else if (began !== undefined) {
            durations.push(performance.now() - began)
            began = undefined
          }
        }
        if (frame.kind !== "health" || frame.state.kind !== "ready") return
        recordMonitorFinality(core, genesis, frame.state)
        if (firstReady === undefined) {
          firstReady = elapsed()
          console.log(
            JSON.stringify({
              mode,
              phase,
              at: new Date().toISOString(),
              firstCommit,
              firstReady,
              readyHeight: frame.state.block.number,
            }),
          )
        }
        if (disconnected !== undefined) {
          console.log(
            JSON.stringify({
              mode,
              phase,
              reconnectMs: elapsed() - disconnected,
              from: last,
              to: frame.state.block.number,
            }),
          )
          disconnected = undefined
        }
        last = frame.state.block.number
        if (ages.length >= target) stop.abort()
      },
    })
  try {
    try {
      await session()
    } catch (error) {
      const closed =
        error instanceof ProtocolError && error.reason === "session-closed"
      if (!closed || firstReady === undefined) throw error
      disconnected = elapsed()
      began = undefined
      firstReady = undefined
      firstCommit = undefined
      await session()
    }
    assert(stop.signal.aborted, "Timed out before enough ready blocks")
    const durationMs = elapsed()
    const position = readMonitorPosition(statePath, genesis)
    const receipt = latestMonitorReceipt(core, genesis)
    assert(position && position.block.number === last)
    assert.deepEqual(receipt, position)
    await verifyCheckpoint(monitor.rpc, statePath, position.block)
    const state = snapshot(statePath)
    console.log(
      JSON.stringify({
        mode,
        phase,
        last,
        elapsed: durationMs,
        evaluationMs: sample(durations),
        firstReceiptAgeMs: sample(ages),
        position,
        state,
        bytes: statSync(statePath).size,
      }),
    )
    return { position, state }
  } finally {
    core.close()
  }
}

const root = mkdtempSync(join(tmpdir(), "fellow-monitor-"))
const original = join(root, "original")
const restored = join(root, "restored")
try {
  const before = await run(original, "cold", blocks)
  cpSync(original, restored, {
    recursive: true,
    errorOnExist: true,
    force: false,
  })
  const copy = workload(restored).monitor.statePath
  assert.deepEqual(readMonitorPosition(copy, genesis), before.position)
  assert.deepEqual(snapshot(copy), before.state)
  const core = openCoreDatabase(join(restored, "agent.sqlite"))
  try {
    assert.deepEqual(latestMonitorReceipt(core, genesis), before.position)
  } finally {
    core.close()
  }
  const after = await run(restored, "warm-restore", 2)
  assert(after.position.sequence > before.position.sequence)
} finally {
  rmSync(root, { recursive: true, force: true })
}
