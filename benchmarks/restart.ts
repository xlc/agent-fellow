import { Database } from "bun:sqlite"
import { strict as assert } from "node:assert"
import { mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { toHex } from "../src/chain/rpc.ts"
import type { Hex } from "../src/chain/source.ts"
import { monitorConfig, validateConfig } from "../src/config.ts"
import {
  type DurableFrame,
  encodeFrame,
  readMonitorFrames,
} from "../src/core/protocol.ts"
import { loopback, root } from "../tests/fixtures/service-rpc.ts"
import { idKey } from "../tests/reactive/fixture.ts"
import { node, seed, size } from "./workload.ts"

const server = loopback(node)
const directory = mkdtempSync(join(tmpdir(), "fellow-restart-"))
const config = validateConfig(
  {
    dataDirectory: directory,
    chains: [
      {
        genesis: node.base.hash,
        label: "Benchmark",
        rpc: `ws://127.0.0.1:${server.port}`,
        monitor: {
          invariants: [
            { id: "sum", module: join(root, "benchmarks/account-sum.ts") },
          ],
        },
      },
    ],
  },
  directory,
)
const chain = config.chains[0]
assert(chain)
const monitor = monitorConfig(config, chain)
const envelope = { version: 1, genesis: chain.genesis } as const
let pending: string[] = []
async function run(phase: string) {
  const expected = node.best
  const start = performance.now()
  const child = Bun.spawn(
    [process.execPath, "--no-env-file", join(root, "src/monitor/main.ts")],
    {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
      timeout: 30000,
    },
  )
  try {
    child.stdin.write(
      encodeFrame({ ...envelope, kind: "init", config: monitor }),
    )
    await child.stdin.flush()
    const received: DurableFrame[] = []
    let readyMs: number | undefined
    let firstReplayMs: number | undefined
    let walBytes = 0
    for await (const frame of readMonitorFrames(
      child.stdout,
      envelope.genesis,
    )) {
      if (frame.kind === "result" || frame.kind === "correction") {
        if (frame.id === pending[0]) firstReplayMs = performance.now() - start
        received.push(frame)
      } else if (frame.kind === "health" && frame.state.kind === "ready") {
        readyMs = performance.now() - start
        assert.equal(frame.state.block.hash, expected.hash)
        walBytes = statSync(`${monitor.statePath}-wal`).size
        if (phase === "rebuild")
          for (const { id } of received)
            child.stdin.write(encodeFrame({ ...envelope, kind: "ack", id }))
        child.stdin.write(encodeFrame({ ...envelope, kind: "shutdown" }))
        await child.stdin.end()
      }
    }
    assert.equal(await child.exited, 0)
    assert(readyMs !== undefined)
    assert.deepEqual(
      received.slice(0, pending.length).map((f) => f.id),
      pending,
    )
    const result = received.at(-1)
    assert(result?.kind === "result" && result.block.hash === expected.hash)
    const raw = expected.tries.get(null)
    assert(raw)
    assert.deepEqual(result.outcome, {
      kind: "evaluated",
      status: "ok",
      message: String(
        [...raw.values()].reduce((sum, v) => sum + BigInt(v), 0n),
      ),
    })
    pending = received.map((f) => f.id)
    const db = new Database(monitor.statePath, { readonly: true })
    try {
      const active = db
        .query<{ generation: string }, []>(
          "SELECT generation FROM monitor_checkpoint",
        )
        .get()
      assert(active)
      const retained = new Map<Hex, Hex>()
      for (const row of db
        .query<{ key: Uint8Array; value: Uint8Array }, [string]>(
          "SELECT key,value FROM raw_storage WHERE generation=?",
        )
        .iterate(active.generation))
        retained.set(toHex(row.key), toHex(row.value))
      assert.deepEqual(retained, raw)
      const backlog = db
        .query<{ n: number }, []>("SELECT count(*) AS n FROM result_outbox")
        .get()?.n
      assert.equal(backlog, phase === "rebuild" ? 0 : pending.length)
      console.log(
        JSON.stringify({
          phase,
          seed,
          size,
          bun: Bun.version,
          platform: process.platform,
          arch: process.arch,
          readyMs,
          firstReplayMs,
          block: expected.hash,
          number: expected.number,
          replayed: received.length - 1,
          pending: backlog,
          walBytesAtReady: walBytes,
          dbBytesAfterStop: statSync(monitor.statePath).size,
          processMaxRSS: child.resourceUsage()?.maxRSS,
        }),
      )
      return active.generation
    } finally {
      db.close()
    }
  } finally {
    if (child.exitCode === null) child.kill()
    await child.exited
  }
}
try {
  const initial = node.base.tries.get(null)
  assert(initial)
  node.best = node.block(2, node.base, {
    ...Object.fromEntries(initial),
    [idKey(0)]: "0xff",
  })
  const generation = await run("cold")
  assert.equal(await run("warm"), generation)
  // The monitor misses two heads while its process is stopped.
  for (const tag of [3, 4]) {
    const rows = node.best.tries.get(null)
    assert(rows)
    node.best = node.block(tag, node.best, {
      ...Object.fromEntries(rows),
      [idKey(size - 1)]: tag === 3 ? "0x10" : "0x11",
    })
  }
  assert.equal(await run("catch-up"), generation)
  // Remove the newest rollback edge only in this stopped, disposable database.
  const fault = new Database(monitor.statePath)
  try {
    fault.exec("PRAGMA foreign_keys=ON")
    fault.transaction(() => {
      fault.run("DELETE FROM storage_undo WHERE target_hash=?", [
        node.best.hash,
      ])
      assert.equal(
        fault.run("DELETE FROM applied_transitions WHERE target_hash=?", [
          node.best.hash,
        ]).changes,
        1,
      )
    })()
  } finally {
    fault.close()
  }
  assert.notEqual(await run("rebuild"), generation)
} finally {
  await server.stop(true)
  rmSync(directory, { recursive: true, force: true })
}
