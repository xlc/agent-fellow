import { expect, test } from "bun:test"
import type {
  PinnedStorage,
  SnapshotEvent,
  StorageChange,
  WatchPlan,
} from "../../src/chain/source.ts"
import { openStateRepository } from "../../src/db/state-repository.ts"
import {
  downloadGeneration,
  reconcileSnapshot,
} from "../../src/monitor/snapshot.ts"
import { StateStore } from "../../src/monitor/state-store.ts"
import { prepareStorage } from "../../src/monitor/transition.ts"
import { WatchCoverage } from "../../src/monitor/watch-coverage.ts"
import { RpcFixture } from "../chain/rpc-fixture.ts"
import { change } from "../reactive/fixture.ts"

const node = new RpcFixture()
const block = node.block(2, node.base)
const watch: WatchPlan = {
  keys: [{ key: "0xff", childTrie: null }],
  mainTriePrefixes: ["0xaa", "0xaa01"],
  childTriePrefixes: [{ childTrie: "0x01", prefix: "0xaa" }],
}
const coverage = new WatchCoverage(watch)
const complete: SnapshotEvent = {
  kind: "complete",
  blockHash: block.hash,
  covered: watch,
}
function pinned(events: SnapshotEvent[]): PinnedStorage {
  return {
    block,
    signal: AbortSignal.timeout(2000),
    async *snapshot() {
      yield* events
    },
  }
}
test("stages only pinned differences including omitted exact keys and emptied child ranges", async () => {
  const child = { ...change("0xaa01", 1), childTrie: "0x01" as const }
  const raw = new StateStore([
    child,
    change("0xaa01", 1),
    change("0xaa02", 2),
    change("0xff", 4),
    change("0x10", 4),
  ])
  const empty = { ...change("0xaa03", 0), value: new Uint8Array() }
  const changes = await reconcileSnapshot(
    pinned([{ kind: "rows", rows: [change("0xaa01", 1), empty] }, complete]),
    coverage,
    raw,
  )
  expect(changes).toEqual([
    empty,
    change("0xff", null),
    change("0xaa02", null),
    { ...child, value: null },
  ])
  expect(raw.get(child)).toEqual(Uint8Array.of(1))
  raw.applyTransition(changes)
  expect([...raw.scanPrefix({ childTrie: null, prefix: "0x" })]).toEqual([
    change("0xaa01", 1),
    change("0x10", 4),
    empty,
  ])
  expect(raw.has(child)).toBe(false)
})
test("invalid snapshot completion leaves the cached state untouched", async () => {
  const raw = new StateStore([change("0xaa01", 1)])
  const rows: SnapshotEvent = { kind: "rows", rows: [change("0xaa01", 2)] }
  const cases: SnapshotEvent[][] = [
    [rows],
    [rows, { ...complete, blockHash: "0x00" }],
    [rows, { ...complete, covered: { keys: [], mainTriePrefixes: [] } }],
    [rows, complete, rows],
    [rows, rows, complete],
    [{ kind: "rows", rows: [change("0x10", 1)] }, complete],
  ]
  for (const events of cases) {
    await expect(
      reconcileSnapshot(pinned(events), coverage, raw),
    ).rejects.toMatchObject({ kind: "incomplete" })
    expect(raw.get({ childTrie: null, key: "0xaa01" })).toEqual(
      Uint8Array.of(1),
    )
  }
})

test("keeps staged page bytes and compares storage addresses by content", async () => {
  const raw = new StateStore([change("0xaaff", 1)])
  const temp = Uint8Array.of(2)
  const target = pinned([])
  const changes = await reconcileSnapshot(
    {
      ...target,
      async *snapshot() {
        yield {
          kind: "rows",
          rows: [{ childTrie: null, key: "0xaaFF", value: temp }],
        }
        temp[0] = 3
        yield {
          kind: "rows",
          rows: [{ childTrie: null, key: "0xaa04", value: temp }],
        }
        yield complete
      },
    },
    coverage,
    raw,
  )
  raw.applyTransition(changes)
  expect(raw.get({ childTrie: null, key: "0xaaff" })).toEqual(Uint8Array.of(2))
  expect(raw.get({ childTrie: null, key: "0xaa04" })).toEqual(Uint8Array.of(3))
})

test("cold import stages batches until coverage completes and releases an interrupted generation", async () => {
  const repo = openStateRepository(":memory:", node.base.hash)
  const rows: SnapshotEvent = {
    kind: "rows",
    rows: [change("0xaa01", 1), change("0xaa02", 2)],
  }
  try {
    await expect(
      downloadGeneration(repo, pinned([rows]), watch, 1),
    ).rejects.toMatchObject({ kind: "incomplete" })
    expect(repo.readCheckpoint().active).toBeNull()
    const generation = await downloadGeneration(
      repo,
      pinned([rows, complete]),
      watch,
      1,
    )
    // The replacement is still owned by this writer. Any reclaimable row is from the failed attempt.
    expect(repo.cleanupInactiveGeneration(1)).toBe(0)
    expect(repo.readCheckpoint().active).toBeNull()
    expect<readonly StorageChange[]>([
      ...repo.iterateState(generation),
    ]).toEqual(rows.rows)
    repo.activateGeneration({
      expected: repo.readCheckpoint(),
      generation,
      best: { block, watch, runtimes: [] },
      finalized: block,
      changes: [],
      results: [],
      observations: [],
      path: [],
    })
    expect(repo.readCheckpoint().active?.generation).toBe(generation)
  } finally {
    repo.close()
  }
})

test("a superseded import releases its rows while the last RPC read is still pending", async () => {
  const repo = openStateRepository(":memory:", node.base.hash)
  const stop = new AbortController()
  const reading = Promise.withResolvers<void>()
  const finishRead = Promise.withResolvers<void>()
  const original = downloadGeneration(
    repo,
    {
      block,
      signal: stop.signal,
      async *snapshot() {
        yield { kind: "rows", rows: [change("0xaa01", 1)] }
        reading.resolve()
        await finishRead.promise
        yield complete
      },
    },
    watch,
    1,
  )
  try {
    await reading.promise
    stop.abort()
    const rows = [change("0xaa02", 2)]
    const replacement = await downloadGeneration(
      repo,
      pinned([{ kind: "rows", rows }, complete]),
      watch,
      1,
    )
    finishRead.resolve()
    await expect(original).rejects.toMatchObject({ kind: "cancelled" })
    expect(repo.cleanupInactiveGeneration(1)).toBe(0)
    expect<StorageChange[]>([...repo.iterateState(replacement)]).toEqual(rows)
  } finally {
    finishRead.resolve()
    await original.catch(() => {})
    repo.close()
  }
})

test("direct writes update retained scopes and pinned reads supply new and child scopes", async () => {
  const oldWatch: WatchPlan = { keys: [], mainTriePrefixes: ["0xaa", "0xdd"] }
  const nextWatch: WatchPlan = {
    keys: [change("0xdd02", null)],
    mainTriePrefixes: ["0xaa", "0xbb"],
    childTriePrefixes: [{ childTrie: "0x01", prefix: "0xaa" }],
  }
  const parent = {
    block: node.base,
    watch: oldWatch,
    runtimes: [],
  }
  const childRow = { ...change("0xaa01", 6), childTrie: "0x01" as const }
  const raw = new StateStore([
    change("0xaa01", 1),
    change("0xdd01", 2),
    change("0xdd02", 3),
  ])
  const requests: WatchPlan[] = []
  const target = {
    ...pinned([]),
    async *snapshot(w: WatchPlan): AsyncGenerator<SnapshotEvent> {
      requests.push(w)
      yield { kind: "rows", rows: [change("0xbb01", 5), childRow] }
      yield { kind: "complete", covered: w, blockHash: block.hash }
    },
  }
  const feed = {
    async writesAt() {
      return {
        blockHash: block.hash,
        covered: { ...nextWatch, childTriePrefixes: [] },
        changes: [change("0xaa01", 4), change("0xbb01", 9)],
      }
    },
  }
  const staged = await prepareStorage(target, parent, nextWatch, raw, {
    feed,
    waitMs: 10,
  })
  expect(requests).toEqual([
    {
      keys: [],
      mainTriePrefixes: ["0xbb"],
      childTriePrefixes: nextWatch.childTriePrefixes,
    },
  ])
  const delta = raw.applyTransition(staged)
  expect(delta.changes).toEqual([
    change("0xaa01", 4),
    change("0xbb01", 5),
    childRow,
    change("0xdd01", null),
  ])
  raw.applyTransition(delta.undo)
  expect(raw.get(change("0xdd01", 0))).toEqual(Uint8Array.of(2))
  expect(raw.has(childRow)).toBe(false)
})

test("same-block coverage changes retain covered keys and read widened ranges in their own tries", async () => {
  const retained = change("0xbb01", 3)
  const absent = { key: "0xbb02" as const, childTrie: null }
  const added = { ...change("0xaa02", 0), value: new Uint8Array() }
  const child = {
    ...added,
    childTrie: "0x01" as const,
    value: Uint8Array.of(4),
  }
  const initial = [change("0xaa01", 1), retained, change("0xbb03", 5)]
  const raw = new StateStore(initial)
  const previous = {
    keys: [],
    mainTriePrefixes: ["0xaa01", "0xbb"],
  } satisfies WatchPlan
  const watch = {
    keys: [retained, absent, { key: child.key, childTrie: child.childTrie }],
    mainTriePrefixes: ["0xaa"],
  } satisfies WatchPlan
  const requests: WatchPlan[] = []
  const target = {
    ...pinned([]),
    async *snapshot(request: WatchPlan): AsyncGenerator<SnapshotEvent> {
      requests.push(request)
      yield { kind: "rows", rows: [change("0xaa01", 1), added, child] }
      yield { kind: "complete", blockHash: block.hash, covered: request }
    },
  }
  raw.applyTransition(
    await prepareStorage(
      target,
      { block, watch: previous },
      watch,
      raw,
      "checkpoint",
    ),
  )
  expect(requests).toEqual([
    {
      keys: [{ key: child.key, childTrie: child.childTrie }],
      mainTriePrefixes: ["0xaa"],
      childTriePrefixes: [],
    },
  ])
  expect([...raw.scanPrefix({ childTrie: null, prefix: "0x" })]).toEqual([
    change("0xaa01", 1),
    retained,
    added,
  ])
  expect(raw.get(child)).toEqual(child.value)
  expect(raw.has(absent)).toBe(false)
})

test("complete empty feed avoids scans while a missing main scope or a wrong hash requires the full pin", async () => {
  const previous = {
    block: node.base,
    watch,
    runtimes: [],
  }
  const raw = new StateStore([change("0xaa01", 1)])
  const requests: WatchPlan[] = []
  const target = {
    ...pinned([]),
    async *snapshot(w: WatchPlan): AsyncGenerator<SnapshotEvent> {
      requests.push(w)
      yield { kind: "complete", blockHash: block.hash, covered: w }
    },
  }
  const batch = {
    covered: watch,
    blockHash: block.hash,
    changes: [],
  }
  const feed = { writesAt: async () => batch }
  expect(
    await prepareStorage(target, previous, watch, raw, { feed, waitMs: 0 }),
  ).toEqual([])
  expect(requests).toEqual([])
  expect(raw.prefixScans).toBe(0)
  for (const invalid of [
    { ...batch, blockHash: block.parentHash },
    { ...batch, covered: { keys: [], mainTriePrefixes: ["0xaa" as const] } },
  ]) {
    expect(
      await prepareStorage(target, previous, watch, raw, {
        feed: { writesAt: async () => invalid },
        waitMs: 0,
      }),
    ).toEqual([change("0xaa01", null)])
  }
  const unused = {
    writesAt: async () => {
      throw new Error("unexpected feed read")
    },
  }
  await prepareStorage(target, previous, watch, raw)
  await prepareStorage(target, previous, watch, raw, "checkpoint")
  await prepareStorage(target, { ...previous, block }, watch, raw, {
    feed: unused,
    waitMs: 0,
  })
  expect(requests).toEqual([watch, watch, watch, watch, watch])
})

test("removing the last declaration can finish while the feed is silent", async () => {
  const raw = new StateStore([change("0xaa01", 1)])
  const target = {
    ...pinned([]),
    snapshot() {
      throw new Error("Unexpected snapshot")
    },
  }
  const changes = await prepareStorage(
    target,
    { block: node.base, watch },
    { keys: [], mainTriePrefixes: [] },
    raw,
    {
      feed: {
        writesAt: async () => {
          throw new Error("Unexpected feed wait")
        },
      },
      waitMs: 100,
    },
  )
  expect(raw.applyTransition(changes).undo).toEqual([change("0xaa01", 1)])
})
