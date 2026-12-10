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
import { createClient } from "@polkadot-api/substrate-client"
import { getWsProvider } from "@polkadot-api/ws-provider"
import type { Hex } from "../src/chain/source.ts"
import { encodeFrame, readMonitorFrames } from "../src/core/protocol.ts"
import { assetHubGenesis } from "../src/runtime/frame-migrations.ts"
import type { CheckOutcome } from "../src/types.ts"
import { liveMonitorConfig, root } from "./live-config.ts"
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
const dir = mkdtempSync(join(tmpdir(), "fellow-live-monitor-"))
const monitor = liveMonitorConfig(
  rpc,
  dir,
  scope === "full" ? "full" : "controls",
)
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
  const sample: {
    hash: Hex
    number: number
    observedAt: number
    deliveredAt: number
  }[] = []
  let stopping = false
  let issuance: { block: Hex; outcome: CheckOutcome } | undefined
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
    if (frame.checkId === "total-issuance")
      issuance = { block: frame.block.hash, outcome: frame.outcome }
    if (
      readyMs === undefined ||
      frame.checkId !== monitor.invariants.at(-1)?.id
    )
      continue
    const previous = sample.at(-1)
    if (previous && frame.block.number !== previous.number + 1)
      sample.length = 0
    sample.push({ ...frame.block, observedAt: frame.observedAt, deliveredAt })
    if (sample.length === heads + 1) {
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
  // Adjacent block numbers can still cross branches. Verify parents outside the timed window.
  const client = createClient(getWsProvider(rpc))
  const signal = AbortSignal.timeout(30000)
  const intervals: number[] = []
  const latencies: number[] = []
  try {
    let previous = sample[0]
    assert(previous)
    for (const point of sample.slice(1)) {
      const header = await client.request<{ parentHash: Hex } | null>(
        "chain_getHeader",
        [point.hash],
        signal,
      )
      assert.equal(
        header?.parentHash,
        previous.hash,
        "Timing window crossed different branches",
      )
      intervals.push(point.observedAt - previous.observedAt)
      latencies.push(point.deliveredAt - point.observedAt)
      previous = point
    }
  } finally {
    client.destroy()
  }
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
      issuance?.outcome.kind === "evaluated" &&
        issuance.block === sample.at(-1)?.hash,
      "Missing final evaluated issuance result",
    )
    await verifyIssuance(rpc, issuance.block, issuance.outcome)
  }
} finally {
  if (child.exitCode === null) child.kill("SIGKILL")
  await child.exited
  rmSync(dir, { recursive: true, force: true })
}
