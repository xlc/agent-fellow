import { expect, test } from "bun:test"
import type {
  PinnedBlock,
  SnapshotEvent,
  WatchPlan,
} from "../../src/chain/source.ts"
import { reconcileSnapshot } from "../../src/monitor/snapshot.ts"
import { StateStore } from "../../src/monitor/state-store.ts"
import { RpcFixture } from "../chain/rpc-fixture.ts"
import { change } from "../reactive/fixture.ts"

const block = new RpcFixture().base
const watch: WatchPlan = {
  keys: [{ key: "0xff", childTrie: null }],
  mainTriePrefixes: ["0xaa", "0xaa01"],
  childTriePrefixes: [{ childTrie: "0x01", prefix: "0xaa" }],
}
const complete: SnapshotEvent = {
  kind: "complete",
  blockHash: block.hash,
  covered: watch,
}
function pinned(events: SnapshotEvent[]): PinnedBlock {
  return {
    block,
    signal: AbortSignal.timeout(2000),
    async *snapshot() {
      yield* events
    },
    runtime: () => Promise.reject(new Error("Unexpected runtime read")),
    executionRuntime: async () => null,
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
    watch,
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
      reconcileSnapshot(pinned(events), watch, raw),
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
    watch,
    raw,
  )
  raw.applyTransition(changes)
  expect(raw.get({ childTrie: null, key: "0xaaff" })).toEqual(Uint8Array.of(2))
  expect(raw.get({ childTrie: null, key: "0xaa04" })).toEqual(Uint8Array.of(3))
})
