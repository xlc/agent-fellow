import { strict as assert } from "node:assert"
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { Hex } from "../src/chain/source.ts"
import { monitorConfig, validateConfig } from "../src/config.ts"
import { encodeFrame, readMonitorFrames } from "../src/core/protocol.ts"
import { assetHubGenesis } from "../src/runtime/frame-migrations.ts"
import { verifyIssuance } from "./verify-issuance.ts"

const [rpc, scope = "full", count = "12", recovery] = process.argv.slice(2)
assert(
  rpc && ["full", "controls"].includes(scope),
  "Provide a trusted Asset Hub WebSocket endpoint and full or controls",
)
assert(
  !recovery || ["feed-gap", "overflow"].includes(recovery),
  "Use feed-gap or overflow for fault injection",
)
assert(
  !recovery || scope === "full",
  "Recovery measurements require the full watch set",
)
const heads = Number(count)
assert(
  Number.isSafeInteger(heads) && heads >= 2 && heads <= 100,
  "Use 2–100 consecutive heads",
)
const root = fileURLToPath(new URL("../", import.meta.url))
const dir = mkdtempSync(join(tmpdir(), "fellow-live-monitor-"))
const invariants = [
  { id: "migration-health", module: join(root, "checks/migration-health.ts") },
]
if (scope === "full")
  invariants.push({
    id: "total-issuance",
    module: join(root, "checks/total-issuance/index.ts"),
  })
const config = validateConfig(
  {
    dataDirectory: dir,
    chains: [
      {
        genesis: assetHubGenesis,
        label: "Polkadot Asset Hub",
        rpc,
        monitor: {
          trustStorageFeed: true,
          limits: {
            snapshotBatchSize: 1000,
            fetchConcurrency: 4,
            maxBufferedHeads: 128,
            evaluationTimeoutMs: 240000,
          },
          invariants,
        },
      },
    ],
  },
  dir,
)
const target = config.chains[0]
assert(target)
const monitor = monitorConfig(config, target)
const envelope = { version: 1, genesis: assetHubGenesis } as const
const start = performance.now()
const child = Bun.spawn(
  [
    process.execPath,
    "--no-env-file",
    ...(recovery
      ? [join(root, "benchmarks/recovery-monitor.ts"), recovery]
      : [join(root, "src/monitor/main.ts")]),
  ],
  {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
    timeout: 360000,
    killSignal: "SIGKILL",
  },
)
try {
  child.stdin.write(encodeFrame({ ...envelope, kind: "init", config: monitor }))
  await child.stdin.flush()
  const recoveryFile = join(dirname(monitor.statePath), "recovery.json")
  let readyMs: number | undefined
  let previous: { hash: Hex; number: number; observedAt: number } | undefined
  let intervals: number[] = []
  let latencies: number[] = []
  let stopping = false
  let diagnostic: { block: Hex; reason: string } | undefined
  for await (const frame of readMonitorFrames(child.stdout, assetHubGenesis)) {
    if (stopping) continue
    if (
      frame.kind === "health" &&
      frame.state.kind === "ready" &&
      readyMs === undefined &&
      (!recovery || existsSync(recoveryFile))
    ) {
      readyMs = performance.now() - start
      console.log(
        JSON.stringify({
          phase: "ready",
          ...(recovery
            ? { recovery: JSON.parse(readFileSync(recoveryFile, "utf8")) }
            : {}),
          scope,
          readyMs,
          block: frame.state.block,
        }),
      )
    }
    if (frame.kind !== "result" && frame.kind !== "correction") continue
    const deliveredAt = Date.now()
    child.stdin.write(encodeFrame({ ...envelope, kind: "ack", id: frame.id }))
    await child.stdin.flush()
    if (frame.kind !== "result") continue
    console.log(
      JSON.stringify({
        scope,
        check: frame.checkId,
        block: frame.block,
        runtime: frame.runtime,
        outcome: frame.outcome,
        observedAt: frame.observedAt,
        deliveredAt,
      }),
    )
    if (
      frame.checkId === "total-issuance" &&
      frame.outcome.kind === "unsupported"
    )
      diagnostic = { block: frame.block.hash, reason: frame.outcome.reason }
    if (readyMs === undefined || frame.checkId !== invariants.at(-1)?.id)
      continue
    if (previous && frame.block.number === previous.number + 1) {
      intervals.push(frame.observedAt - previous.observedAt)
      latencies.push(deliveredAt - frame.observedAt)
    } else {
      intervals = []
      latencies = []
    }
    previous = { ...frame.block, observedAt: frame.observedAt }
    if (latencies.length === heads) {
      stopping = true
      child.stdin.write(encodeFrame({ ...envelope, kind: "shutdown" }))
      await child.stdin.end()
    }
  }
  const exitCode = await child.exited
  assert.equal(
    exitCode,
    0,
    `Monitor exited before the sample completed, signal ${child.signalCode}`,
  )
  assert(stopping, "Incomplete head sample")
  const mean = (x: number[]) => x.reduce((a, b) => a + b, 0) / x.length
  console.log(
    JSON.stringify({
      scope,
      heads,
      bun: Bun.version,
      platform: process.platform,
      arch: process.arch,
      readyMs,
      meanObservedIntervalMs: mean(intervals),
      meanObservationToResultMs: mean(latencies),
      maxObservationToResultMs: Math.max(...latencies),
      dbBytes: statSync(monitor.statePath).size,
      processMaxRSS: child.resourceUsage()?.maxRSS,
    }),
  )
  if (scope === "full") {
    assert(
      diagnostic && diagnostic.block === previous?.hash,
      "Missing final issuance diagnostic",
    )
    await verifyIssuance(rpc, diagnostic.block, diagnostic.reason)
  }
} finally {
  if (child.exitCode === null) child.kill("SIGKILL")
  await child.exited
  rmSync(dir, { recursive: true, force: true })
}
