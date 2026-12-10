import { strict as assert } from "node:assert"
import { mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openStateSource } from "../src/chain/client.ts"
import { toHex } from "../src/chain/rpc.ts"
import type { Hex } from "../src/chain/source.ts"
import { monitorConfig, validateConfig } from "../src/config.ts"
import type { DurableFrame } from "../src/core/protocol.ts"
import { openStateRepository } from "../src/db/state-repository.ts"
import type { LoadedInvariant } from "../src/invariants/definition.ts"
import { MonitorTransitions } from "../src/monitor/checkpoint.ts"
import type { HeadRun } from "../src/monitor/head-buffer.ts"
import { InvariantRegistry } from "../src/runtime/registry.ts"
import { type FixtureBlock, RpcFixture } from "../tests/chain/rpc-fixture.ts"
import { accounts, idKey } from "../tests/reactive/fixture.ts"

const size = Number(process.argv[2] ?? 2000)
const samples = Number(process.argv[3] ?? 20)
assert(
  Number.isSafeInteger(size) && size > 0 && size <= 65536,
  "Use 1–65,536 accounts",
)
assert(
  Number.isSafeInteger(samples) && samples >= 4 && samples <= 200,
  "Use 4–200 sample heads",
)
const seed = 1701
const node = new RpcFixture()
const initial = node.base.tries.get(null)
assert(initial)
const byte = (n: number): Hex => `0x${(n % 256).toString(16).padStart(2, "0")}`
for (let i = 0; i < size; i++) initial.set(idKey(i), byte(seed + i * 17))

let decodeMs = 0
let projectionMs = 0
let commitMs = 0
const invariant: LoadedInvariant = {
  reference: { id: "sum", module: import.meta.path, category: "general" },
  definition: {
    id: "sum",
    revision: "1",
    declare: () => ({
      controls: { keys: [], mainTriePrefixes: [] },
      data: { keys: [], mainTriePrefixes: ["0xaa"] },
      select: () => ({
        kind: "run",
        key: "byte-accounts",
        build({ storage, computed }) {
          const values = storage.map({
            ...accounts,
            codec: {
              ...accounts.codec,
              decode(raw) {
                const start = performance.now()
                const value = accounts.codec.decode(raw)
                decodeMs += performance.now() - start
                return value
              },
            },
          })
          const sum = values.sum("account total", (value) => {
            const start = performance.now()
            const contribution = BigInt(value)
            projectionMs += performance.now() - start
            return contribution
          })
          return computed("result", () => ({
            kind: "evaluated",
            status: "ok",
            message: String(sum.get()),
          }))
        },
      }),
    }),
  },
}
const cfg = validateConfig(
  {
    chains: [
      {
        genesis: node.base.hash,
        label: "Synthetic",
        rpc: "ws://fixture",
        monitor: { invariants: [invariant.reference], trustStorageFeed: true },
      },
    ],
  },
  ".",
)
const chain = cfg.chains[0]
assert(chain)
const config = monitorConfig(cfg, chain)
const dir = mkdtempSync(join(tmpdir(), "fellow-replication-"))
const path = join(dir, "state.sqlite")
const deadline = AbortSignal.timeout(120000)
const repo = openStateRepository(path, node.base.hash)
const source = await openStateSource(
  {
    expectedGenesisHash: node.base.hash,
    provider: node.provider,
    trustStorageFeed: true,
    pageSize: 256,
  },
  deadline,
)
const writer = new MonitorTransitions(
  repo,
  source,
  new InvariantRegistry([invariant]),
  config,
)
function timed<A, R>(fn: (arg: A) => R) {
  return (arg: A) => {
    const start = performance.now()
    const result = fn(arg)
    commitMs += performance.now() - start
    return result
  }
}
repo.activateGeneration = timed(repo.activateGeneration.bind(repo))
repo.commitTransition = timed(repo.commitTransition.bind(repo))

async function measure(
  block: FixtureBlock,
  phase: string,
  recovery: HeadRun["recovery"],
) {
  const head = source.getBestObservation()
  assert.equal(head.block.hash, block.hash)
  commitMs = 0
  decodeMs = 0
  projectionMs = 0
  const rpcFrom = node.requests.length
  const start = performance.now()
  let prepareMs = 0
  const checkpoint = await source.withBlock(
    block.hash,
    deadline,
    async (pin) => {
      const commit = await writer.prepare({
        pin,
        head,
        recovery,
        check: () => pin.signal.throwIfAborted(),
      })
      prepareMs = performance.now() - start
      return commit()
    },
  )
  const totalMs = performance.now() - start
  const pages = node.requests
    .slice(rpcFrom)
    .filter((r) => r.method === "state_getKeysPaged").length
  assert.equal(
    pages > 0,
    phase === "snapshot" || phase === "missing-feed" || phase === "fork",
    phase,
  )
  const reference = block.tries.get(null)
  assert(reference && checkpoint.active)
  const retained = new Map<Hex, Hex>()
  for (const row of repo.iterateState(checkpoint.active.generation)) {
    assert(row.value)
    retained.set(row.key, toHex(row.value))
  }
  assert.deepEqual(retained, reference)
  const expected = [...reference.values()].reduce(
    (a, value) => a + BigInt(value),
    0n,
  )
  const pending = repo.outbox.pending(8)
  const frames = pending.map(
    ({ frame }) => JSON.parse(new TextDecoder().decode(frame)) as DurableFrame,
  )
  const result = frames.find((frame) => frame.kind === "result")
  assert.equal(result?.block.hash, block.hash)
  assert.deepEqual(result?.outcome, {
    kind: "evaluated",
    status: "ok",
    message: String(expected),
  })
  for (const { id } of pending)
    assert(
      repo.outbox.acknowledge({
        kind: "ack",
        version: 1,
        genesis: node.base.hash,
        id,
      }),
    )
  console.log(
    JSON.stringify({
      phase,
      number: block.number,
      hash: block.hash,
      rows: size,
      seed,
      pages,
      totalMs,
      prepareMs,
      decodeMs,
      projectionMs,
      commitMs,
      settlementAndOverheadMs:
        totalMs - prepareMs - commitMs - decodeMs - projectionMs,
      dbBytes: statSync(path).size,
      walBytes: statSync(`${path}-wal`).size,
    }),
  )
  return totalMs
}
async function select(
  block: FixtureBlock,
  changes: [Hex, Hex | null][] | null,
) {
  node.announce(block)
  if (changes) node.writes(block, changes)
  node.select(block)
  for await (const event of source.heads(deadline))
    if (event.kind === "best" && event.block.hash === block.hash) return
  throw new Error("Synthetic source ended")
}
try {
  await measure(node.base, "snapshot", "startup")
  let parent = node.base
  let total = 0
  for (let i = 0; i < samples; i++) {
    const fork = i === samples - 1
    const previous = fork ? node.blocks.get(parent.parentHash) : parent
    assert(previous)
    const raw = previous.tries.get(null)
    assert(raw)
    const data = Object.fromEntries(raw)
    const missing = i === samples - 2
    const changed = fork || missing || i % 2 === 0
    const key = idKey((seed + i * 31) % size)
    const value = byte(Number(raw.get(key)) + 1 + i)
    if (changed) data[key] = value
    const next = node.block(i + 2, previous, data)
    await select(next, missing || fork ? null : changed ? [[key, value]] : [])
    total += await measure(
      next,
      fork ? "fork" : missing ? "missing-feed" : changed ? "feed" : "unchanged",
      fork ? "branch-change" : null,
    )
    parent = next
  }
  console.log(
    JSON.stringify({
      workload: "synthetic-file-backed",
      bun: Bun.version,
      platform: process.platform,
      arch: process.arch,
      seed,
      size,
      samples,
      meanProcessingMs: total / samples,
    }),
  )
} finally {
  writer.dispose()
  source.close()
  repo.close()
  rmSync(dir, { recursive: true, force: true })
}
