import { Database } from "bun:sqlite"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Hex } from "../src/chain/source.ts"
import { encodeFrame, readMonitorFrames } from "../src/core/protocol.ts"
import { assetHubGenesis } from "../src/runtime/frame-migrations.ts"
import type { CheckOutcome } from "../src/types.ts"
import { liveMonitorConfig, root } from "./live-config.ts"
import { verifyIssuance } from "./verify-issuance.ts"

const [rpc] = process.argv.slice(2)
assert(rpc, "Provide a trusted Asset Hub WebSocket endpoint")
const dir = mkdtempSync(join(tmpdir(), "fellow-live-restart-"))
const monitor = liveMonitorConfig(rpc, dir, "full")
const envelope = { version: 1, genesis: assetHubGenesis } as const
type IssuanceOutcome = Extract<CheckOutcome, { kind: "evaluated" }>
const checks = new Map<Hex, IssuanceOutcome>()
let pending: string[] = []
async function start(phase: string) {
  const start = performance.now()
  const child = Bun.spawn(
    [process.execPath, "--no-env-file", join(root, "src/monitor/main.ts")],
    {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
      timeout: 300000,
      killSignal: "SIGKILL",
    },
  )
  let ready: { hash: Hex; number: number } | undefined
  let firstFreshHeight: number | undefined
  let walBytesAtReady = 0
  let readyMs = 0
  let replayed = 0
  let firstReplayMs: number | undefined
  const results = new Map<Hex, CheckOutcome>()
  try {
    child.stdin.write(
      encodeFrame({ ...envelope, kind: "init", config: monitor }),
    )
    await child.stdin.flush()
    for await (const frame of readMonitorFrames(
      child.stdout,
      assetHubGenesis,
    )) {
      if (ready) continue
      if (frame.kind === "result" || frame.kind === "correction") {
        if (replayed < pending.length) {
          assert.equal(frame.id, pending[replayed++], "Outbox replay order")
          firstReplayMs ??= performance.now() - start
          child.stdin.write(
            encodeFrame({ ...envelope, kind: "ack", id: frame.id }),
          )
          await child.stdin.flush()
        } else if (frame.kind === "result")
          firstFreshHeight ??= frame.block.number
        if (frame.kind === "result" && frame.checkId === "total-issuance")
          results.set(frame.block.hash, frame.outcome)
      }
      if (frame.kind === "health" && frame.state.kind === "ready") {
        ready = frame.state.block
        readyMs = performance.now() - start
        walBytesAtReady = statSync(`${monitor.statePath}-wal`).size
        child.stdin.write(encodeFrame({ ...envelope, kind: "shutdown" }))
        await child.stdin.end()
      }
    }
    assert.equal(await child.exited, 0)
    assert(ready && firstFreshHeight !== undefined)
    assert.equal(replayed, pending.length)
    const result = results.get(ready.hash)
    assert(
      result?.kind === "evaluated",
      "Ready head lacks an evaluated issuance result",
    )
    checks.set(ready.hash, result)
    const db = new Database(monitor.statePath, { readonly: true })
    try {
      const checkpoint = db
        .query<{ generation: string; best: Hex; height: number }, []>(
          "SELECT generation,json_extract(best,'$.block.hash') AS best,json_extract(best,'$.block.number') AS height FROM monitor_checkpoint",
        )
        .get()
      assert(checkpoint)
      pending = db
        .query<{ id: string }, []>(
          "SELECT id FROM result_outbox ORDER BY sequence,ordinal",
        )
        .all()
        .map((r) => r.id)
      assert(pending.length)
      console.log(
        JSON.stringify({
          phase,
          ready,
          readyMs,
          firstFreshHeight,
          walBytesAtReady,
          firstReplayMs,
          replayed,
          pending: pending.length,
          generation: checkpoint.generation,
          dbBytes: statSync(monitor.statePath).size,
          peakRSS: child.resourceUsage()?.maxRSS,
        }),
      )
      return { ...checkpoint, firstFreshHeight }
    } finally {
      db.close()
    }
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL")
    await child.exited
  }
}
try {
  const cold = await start("cold")
  const warm = await start("warm")
  assert.equal(warm.generation, cold.generation)
  await Bun.sleep(8000)
  const caught = await start("catch-up")
  assert.equal(caught.generation, warm.generation)
  assert(
    caught.firstFreshHeight > warm.height + 1,
    "No missed best-head interval during the stopped window",
  )
  // Remove only the most recent rollback edge from this stopped, disposable copy.
  const db = new Database(monitor.statePath)
  try {
    db.exec("PRAGMA foreign_keys=ON")
    db.transaction(() => {
      db.run("DELETE FROM storage_undo WHERE target_hash=?", [caught.best])
      assert.equal(
        db.run("DELETE FROM applied_transitions WHERE target_hash=?", [
          caught.best,
        ]).changes,
        1,
      )
    })()
  } finally {
    db.close()
  }
  const rebuilt = await start("rebuild")
  assert.notEqual(rebuilt.generation, cold.generation)
  for (const [hash, outcome] of checks) await verifyIssuance(rpc, hash, outcome)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
