import { Database } from "bun:sqlite"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { monitorConfig, validateConfig } from "../src/config.ts"
import { encodeFrame, readMonitorFrames } from "../src/core/protocol.ts"
import { loopback, root } from "../tests/fixtures/service-rpc.ts"
import { idKey } from "../tests/reactive/fixture.ts"
import { byte, node, seed, size } from "./workload.ts"

const heads = Number(process.argv[3] ?? 2048)
assert(
  Number.isSafeInteger(heads) && heads >= 64 && heads <= 20000,
  "Use 64–20,000 heads",
)
const server = loopback(node)
const dir = mkdtempSync(join(tmpdir(), "fellow-retention-"))
const config = validateConfig(
  {
    dataDirectory: dir,
    chains: [
      {
        genesis: node.base.hash,
        label: "Retention",
        rpc: `ws://127.0.0.1:${server.port}`,
        monitor: {
          trustStorageFeed: true,
          invariants: [
            { id: "sum", module: join(root, "benchmarks/account-sum.ts") },
          ],
        },
      },
    ],
  },
  dir,
)
const chain = config.chains[0]
assert(chain)
const monitor = monitorConfig(config, chain)
const envelope = { version: 1, genesis: node.base.hash } as const
const child = Bun.spawn(
  [process.execPath, "--no-env-file", join(root, "src/monitor/main.ts")],
  {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
    timeout: 240000,
    killSignal: "SIGKILL",
  },
)
function residentBytes() {
  const kib = Number(
    execFileSync("ps", ["-o", "rss=", "-p", String(child.pid)], {
      encoding: "utf8",
    }).trim(),
  )
  assert(Number.isFinite(kib) && kib > 0)
  return kib * 1024
}
let db: Database | undefined
try {
  child.stdin.write(encodeFrame({ ...envelope, kind: "init", config: monitor }))
  await child.stdin.flush()
  let last = -1
  let stopping = false
  let verified = -1
  for await (const frame of readMonitorFrames(child.stdout, chain.genesis)) {
    if (stopping) continue
    const expected = node.best
    const raw = expected.tries.get(null)
    assert(raw)
    if (frame.kind === "result") {
      assert.equal(frame.block.hash, expected.hash)
      const total = [...raw.values()].reduce(
        (sum, value) => sum + Number(value),
        0,
      )
      assert.deepEqual(frame.outcome, {
        kind: "evaluated",
        status: "ok",
        message: String(total),
      })
      child.stdin.write(encodeFrame({ ...envelope, kind: "ack", id: frame.id }))
      await child.stdin.flush()
      verified = expected.number
    }
    if (
      frame.kind !== "health" ||
      frame.state.kind !== "ready" ||
      frame.state.block.hash !== expected.hash ||
      expected.number === last
    )
      continue
    assert.equal(verified, expected.number)
    last = expected.number
    if (last && (last % 8 === 0 || last === heads)) node.finalize(expected)
    if (last % Math.ceil(heads / 8) === 0 || last === heads) {
      if (node.finalized.hash !== expected.hash) node.finalize(expected)
      db ??= new Database(monitor.statePath, { readonly: true })
      const clean = db.query<
        { ready: number },
        [string]
      >(`SELECT 1 AS ready FROM monitor_checkpoint
        WHERE json_extract(finalized,'$.hash')=?
        AND NOT EXISTS(SELECT 1 FROM applied_transitions)
        AND NOT EXISTS(SELECT 1 FROM storage_undo)
        AND NOT EXISTS(SELECT 1 FROM retractable_results)
        AND NOT EXISTS(SELECT 1 FROM result_outbox)`)
      const deadline = AbortSignal.timeout(5000)
      while (!clean.get(expected.hash)) {
        deadline.throwIfAborted()
        await Bun.sleep(2)
      }
      assert.equal(
        db
          .query<{ n: number }, []>("SELECT count(*) AS n FROM raw_storage")
          .get()?.n,
        size,
      )
      const rssBytes = residentBytes()
      console.log(
        JSON.stringify({
          head: last,
          accounts: size,
          seed,
          rssBytes,
          dbBytes: statSync(monitor.statePath).size,
          walBytes: statSync(`${monitor.statePath}-wal`).size,
          rollbackRows: 0,
          pendingFrames: 0,
        }),
      )
    }
    if (last === heads) {
      stopping = true
      await Bun.sleep(5000)
      console.log(
        JSON.stringify({
          phase: "idle",
          idleMs: 5000,
          rssBytes: residentBytes(),
        }),
      )
      db?.close()
      db = undefined
      child.stdin.write(encodeFrame({ ...envelope, kind: "shutdown" }))
      await child.stdin.end()
      continue
    }
    // Keep fixture history only as long as the monitor can still need it.
    for (const [hash, block] of node.blocks)
      if (block !== node.base && block.number < node.finalized.number - 2)
        node.blocks.delete(hash)
    node.requests.length = 0
    const next = node.block(2 + (last % 251), expected)
    const rows = new Map(raw)
    const key = idKey((seed + last * 31) % size)
    const value = byte(Number(rows.get(key)) + 1)
    rows.set(key, value)
    next.tries.set(null, rows)
    node.announce(next)
    node.writes(next, [[key, value]])
    node.select(next)
  }
  assert.equal(await child.exited, 0)
  assert(stopping)
  console.log(
    JSON.stringify({
      heads,
      size,
      bun: Bun.version,
      platform: process.platform,
      arch: process.arch,
      dbBytesAfterStop: statSync(monitor.statePath).size,
      peakRssBytes: child.resourceUsage()?.maxRSS,
    }),
  )
} finally {
  if (child.exitCode === null) child.kill("SIGKILL")
  await child.exited
  db?.close()
  await server.stop(true)
  rmSync(dir, { recursive: true, force: true })
}
