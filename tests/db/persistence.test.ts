import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { migrationProgress as migrationProgressCheck } from "../../checks/shared/migration-health.ts"
import { inspectState } from "../../scripts/inspect-state.ts"
import { TargetAncestry } from "../../src/chain/ancestry.ts"
import type {
  BlockRef,
  RuntimeDescriptor,
  StorageChange,
  WatchPlan,
} from "../../src/chain/source.ts"
import {
  decodeMonitorReceipt,
  MAX_FRAME_BYTES,
} from "../../src/core/protocol.ts"
import { readDatabaseSnapshot } from "../../src/db/connection.ts"
import {
  openStateRepository,
  type StateRepository,
} from "../../src/db/state-repository.ts"
import {
  type HeadContext,
  type MigrationObservation,
  type ObservationChange,
  runtimeIdentity,
  type StagedResult,
  type StagedRollback,
} from "../../src/db/state-types.ts"
import { assertionOutcome } from "../../src/invariants/expect.ts"
import { downloadGeneration } from "../../src/monitor/snapshot.ts"
import {
  planRollback,
  rollbackFrom,
  UnusableRollback,
} from "../../src/monitor/synchronizer.ts"
import {
  migrationProgress,
  migrationStateSchema,
  observeMigration,
} from "../../src/runtime/migrations.ts"
import type { BalancePolicy } from "../../src/statistics/outliers.ts"
import type { Hex } from "../../src/types.ts"

const hash = (value: number): Hex => `0x${value.toString(16).padStart(64, "0")}`
const genesis = hash(1)
const base: BlockRef = {
  hash: genesis,
  number: 0,
  parentHash: hash(0),
  stateRoot: hash(100),
}
const next = (parent: BlockRef, id: number): BlockRef => ({
  hash: hash(id),
  number: parent.number + 1,
  parentHash: parent.hash,
  stateRoot: hash(id + 100),
})
const watches: WatchPlan = { keys: [], mainTriePrefixes: ["0x"] }
const head = (
  block: BlockRef,
  watch = watches,
  runtimes: HeadContext["runtimes"] = [],
): HeadContext => ({ block, watch, runtimes })
const row = (
  key: Hex,
  value: number[] | null,
  childTrie: Hex | null = null,
): StorageChange => ({
  key,
  childTrie,
  value: value === null ? null : Uint8Array.from(value),
})
const observation = (started: number | null): MigrationObservation => ({
  id: "issuance-migration",
  observation: { state: { started } },
})
const result: StagedResult = {
  checkId: "issuance",
  revision: "1",
  runtime: "asset-hub",
  branch: "stable",
  observedAt: 12_345,
  outcome: {
    kind: "evaluated",
    status: "warning",
    message: "Issuance mismatch",
  },
}

function edge(
  from: HeadContext,
  to: BlockRef,
  undo: StorageChange[],
  observations: ObservationChange[] = [],
  kind: StagedRollback["kind"] = "direct",
): StagedRollback {
  return { from, to, undo, observations, kind }
}

function openFixture() {
  const directory = mkdtempSync(join(tmpdir(), "agent-fellow-persistence-"))
  const path = join(directory, "state.sqlite")
  let repo = openStateRepository(path, genesis)
  cleanups.push(() => {
    repo.close()
    rmSync(directory, { recursive: true, force: true })
  })
  return {
    path,
    get repo() {
      return repo
    },
    reopen() {
      repo.close()
      repo = openStateRepository(path, genesis)
      return repo
    },
  }
}

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

function load(repo: StateRepository, at: BlockRef, rows: StorageChange[]) {
  const generation = repo.beginGeneration(at)
  repo.writeSnapshotBatch(generation, rows)
  repo.completeGeneration(generation, at.hash)
  return generation
}

function coldStart(
  repo: StateRepository,
  rows: StorageChange[] = [],
  outlierSettings?: BalancePolicy,
) {
  const generation = load(repo, base, rows)
  return repo.activateGeneration({
    expected: repo.readCheckpoint(),
    best: head(base),
    finalized: base,
    generation,
    changes: [],
    path: [],
    observations: [],
    results: [],
    outlierSettings,
  })
}

function snapshot(repo: StateRepository): StorageChange[] {
  const active = repo.readCheckpoint().active
  if (!active) throw new Error("Fixture has no active generation")
  return [...repo.iterateState(active.generation)]
}

function apply(state: StorageChange[], changes: Iterable<StorageChange>) {
  const key = ({ childTrie, key }: StorageChange) =>
    `${childTrie ?? "main"}/${key}`
  const rows = new Map(state.map((entry) => [key(entry), entry]))
  for (const change of changes) {
    if (change.value === null) rows.delete(key(change))
    else rows.set(key(change), change)
  }
  return [...rows.values()].sort((a, b) => key(b).localeCompare(key(a)))
}

function pending(repo: StateRepository) {
  return repo.outbox
    .pending(100)
    .map(({ frame }) => decodeMonitorReceipt(frame, repo.genesis))
}

test("reenabling transfer scans at a covered finalized head preserves scan coverage", () => {
  const { repo } = openFixture()
  const block = next(base, 2)
  const at = head(block)
  const generation = load(repo, block, [])
  const checkpoint = repo.activateGeneration({
    expected: repo.readCheckpoint(),
    best: at,
    finalized: block,
    generation,
    changes: [],
    path: [],
    observations: [],
    results: [],
    scanEvents: true,
  })
  repo.recordEventScan(checkpoint, {
    hash: block.hash,
    height: block.number,
    branch: "finalized",
    minimum: "100",
    live: true,
    matches: [],
    error: null,
    retryAt: null,
  })
  expect(repo.events.read(block.hash)).toBeUndefined()
  const through = repo.events.progress()?.through
  expect(through).toBe(block.number)
  for (const scanEvents of [false, true]) {
    repo.commitTransition({
      expected: repo.readCheckpoint(),
      best: at,
      finalized: block,
      anchor: block,
      path: [],
      changes: [],
      results: [],
      scanEvents,
    })
  }
  expect(repo.events.progress()).toMatchObject({ active: true, through })
})

const sizeModel = {
  windowBlocks: 1,
  trainingWindows: 1,
  sizePercentile: "50",
  minimumTail: 1,
  maxTrainingLagBlocks: 0,
}

function balanceChanges(...amounts: bigint[]) {
  return new Map(
    amounts.map((after, i) => [`account-${i}`, { before: 0n, after }]),
  )
}

function extendMonitor(
  repo: StateRepository,
  parent: BlockRef,
  block: BlockRef,
  balances?: ReturnType<typeof balanceChanges>,
  outlierSettings?: BalancePolicy,
) {
  const expected = repo.readCheckpoint()
  const finalized = expected.active?.finalized
  if (!finalized) throw new Error("Fixture has no finality")
  return repo.commitTransition({
    expected,
    anchor: parent,
    best: head(block),
    finalized,
    path: parent.hash === block.hash ? [] : [edge(head(parent), block, [])],
    changes: [],
    results: [],
    balanceChanges: balances,
    outlierSettings,
  })
}

test("fixed decreases are exact at full precision and preserve the policy on a shorter fork", () => {
  const fixture = openFixture()
  let { repo } = fixture
  const first = next(base, 2)
  const second = next(first, 3)
  const large = 2n ** 100n
  const debit = (delta: bigint) =>
    new Map([["payer", { before: large + delta, after: large }]])
  coldStart(repo, [], { minimumDecrease: "20" })
  extendMonitor(repo, base, first, debit(19n))
  expect(pending(repo)).toEqual([])
  extendMonitor(repo, first, second, debit(20n))
  repo = fixture.reopen()
  expect(pending(repo)).toMatchObject([
    {
      source: { hash: second.hash },
      outlier: {
        minimum: "20",
        before: (large + 20n).toString(),
        after: large.toString(),
      },
    },
  ])
  const other = next(first, 4)
  repo.commitTransition({
    expected: repo.readCheckpoint(),
    best: head(first),
    anchor: first,
    finalized: base,
    path: [],
    changes: [],
    results: [],
    eventBranches: [{ hash: second.hash, branch: "orphaned" }],
  })
  extendMonitor(repo, first, first, undefined, { minimumDecrease: "21" })
  extendMonitor(repo, first, other, debit(20n))
  expect(pending(repo).at(-1)).toMatchObject({
    source: { hash: other.hash },
    outlier: { minimum: "20" },
  })
  const third = next(other, 5)
  extendMonitor(repo, other, third, debit(20n))
  expect(pending(repo)).toHaveLength(3)
  extendMonitor(repo, third, next(third, 6), debit(21n))
  expect(pending(repo).at(-1)).toMatchObject({ outlier: { minimum: "21" } })
})

test("a window-width change leaves the alignment gap unscored and trains from its facts", () => {
  const fixture = openFixture()
  let { repo } = fixture
  coldStart(repo, [], { ...sizeModel, windowBlocks: 2 })
  const one = next(base, 2)
  extendMonitor(repo, base, one, balanceChanges(1n, 3n))
  extendMonitor(repo, one, one, undefined, { ...sizeModel, windowBlocks: 3 })
  repo = fixture.reopen()
  let parent = one
  for (const id of [3, 4, 5]) {
    const block = next(parent, id)
    const committed = extendMonitor(repo, parent, block, balanceChanges(1n, 3n))
    if (block.number === 3)
      repo.advanceFinality(
        committed,
        block,
        undefined,
        undefined,
        [one, parent, block].map(({ hash }) => ({ hash, branch: "finalized" })),
      )
    parent = block
  }
  expect(
    readDatabaseSnapshot(fixture.path, (db) =>
      db
        .query("SELECT start,end,policy FROM outlier_windows ORDER BY start")
        .all(),
    ),
  ).toEqual([
    { start: 1, end: 2, policy: 1 },
    { start: 4, end: 6, policy: 4 },
  ])
  expect(pending(repo).at(-1)).toMatchObject({
    source: { number: 4 },
    outlier: { scoringStart: 4, baseline: { start: 1, end: { number: 3 } } },
  })
})

test("a long unfinalized jump cannot discard training samples on a shorter fork", () => {
  const fixture = openFixture()
  let { repo } = fixture
  coldStart(repo, [], sizeModel)
  const one = next(base, 2)
  extendMonitor(repo, base, one, balanceChanges(1n, 3n))
  function jump(anchor: BlockRef, target: BlockRef, finalized: BlockRef) {
    repo.commitTransition({
      expected: repo.readCheckpoint(),
      best: head(target),
      finalized,
      anchor,
      path: [edge(head(anchor), target, [], [], "net")],
      changes: [],
      results: [],
    })
    repo.compactFindings()
  }
  const distant = { ...next(one, 200), number: 199, parentHash: hash(199) }
  jump(one, distant, base)
  repo = fixture.reopen()
  const two = next(one, 3)
  repo.commitTransition({
    expected: repo.readCheckpoint(),
    best: head(two),
    finalized: one,
    anchor: one,
    path: [edge(head(one), two, [])],
    changes: [],
    results: [],
    eventBranches: [{ hash: one.hash, branch: "finalized" }],
    balanceChanges: balanceChanges(5n),
  })
  expect(pending(repo).at(-1)).toMatchObject({
    source: { hash: two.hash },
    outlier: { scoringStart: 2, size: { cutoff: "1" } },
  })

  const settled = { ...distant, hash: hash(201) }
  jump(two, settled, settled)
  expect(
    readDatabaseSnapshot(fixture.path, (db) =>
      db
        .query(
          "SELECT (SELECT count(*) FROM outlier_blocks) AS blocks, (SELECT count(*) FROM outlier_windows) AS windows",
        )
        .get(),
    ),
  ).toEqual({ blocks: 0, windows: 0 })
})

test("compaction preserves a frozen model until finality rules out replacing its window", () => {
  const fixture = openFixture()
  let { repo } = fixture
  coldStart(repo, [], sizeModel)
  const one = next(base, 2)
  const committed = extendMonitor(repo, base, one, balanceChanges(1n, 3n))
  repo.advanceFinality(committed, one, undefined, undefined, [
    { hash: one.hash, branch: "finalized" },
  ])
  const two = next(one, 3)
  extendMonitor(repo, one, two, balanceChanges(4n))
  const three = next(two, 4)
  extendMonitor(repo, two, three)
  extendMonitor(repo, three, next(three, 5))
  repo.compactFindings()
  repo = fixture.reopen()
  const other = next(one, 6)
  repo.commitTransition({
    expected: repo.readCheckpoint(),
    best: head(other),
    finalized: one,
    anchor: one,
    path: [edge(head(one), other, [])],
    changes: [],
    results: [],
    eventBranches: [{ hash: two.hash, branch: "orphaned" }],
    balanceChanges: balanceChanges(5n),
  })
  expect(pending(repo).at(-1)).toMatchObject({
    source: { hash: other.hash },
    outlier: { scoringStart: 2, size: { cutoff: "1" } },
  })
})

test("read-only inspection bounds raw reads to the active generation, prefix and trie", () => {
  const { repo, path } = openFixture()
  coldStart(repo, [
    row("0xffff", []),
    row("0xffff01", [8]),
    row("0xffff", [9], "0x01"),
    row("0xaaaa", [1]),
  ])
  load(repo, base, [row("0xffff", [7])])
  const checkpoint = repo.readCheckpoint()
  expect(inspectState(path, { prefix: "0xffff", limit: 1 })).toMatchObject({
    database: "monitor",
    genesis,
    best: base,
    sequence: checkpoint.sequence,
    cached: {
      childTrie: null,
      rows: [{ key: "0xffff", value: "0x" }],
      truncated: true,
    },
  })
  expect(
    inspectState(path, { key: "0xFFFF", child: "0x01", limit: 1 }),
  ).toMatchObject({
    cached: { rows: [{ key: "0xffff", value: "0x09" }], truncated: false },
  })
  expect(inspectState(path, { prefix: "0xaaab", limit: 10 })).toMatchObject({
    cached: { rows: [], truncated: false },
  })
  expect(() => inspectState(`${path}-missing`, { limit: 10 })).toThrow()
  expect(repo.readCheckpoint()).toEqual(checkpoint)
})

test("restores BLOB identity and removes interrupted imports without changing the active snapshot", () => {
  const fixture = openFixture()
  const initial = coldStart(fixture.repo, [
    row("0xAA", [1]),
    row("0xaa", []),
    row("0xaa", [3], "0x44"),
  ])
  const loading = fixture.repo.beginGeneration(next(base, 2))
  fixture.repo.writeSnapshotBatch(loading, [
    row("0x01", [4]),
    row("0x11", null),
  ])
  expect(() =>
    fixture.repo.completeGeneration(loading, base.hash),
  ).toThrowErrorMatchingSnapshot()
  expect(() =>
    fixture.repo.writeSnapshotBatch(loading, [
      row("0x02", [1]),
      row("0x03", [], "0x"),
    ]),
  ).toThrowErrorMatchingSnapshot()
  const staged: StorageChange[] = [...fixture.repo.iterateState(loading)]
  expect(staged).toEqual([row("0x01", [4])])
  expect(fixture.repo.cleanup(1, 0)).toBe(0)

  const reopened = fixture.reopen()
  expect(() =>
    openStateRepository(fixture.path, hash(99)),
  ).toThrowErrorMatchingSnapshot()
  expect(reopened.readCheckpoint()).toEqual(initial)
  expect(snapshot(reopened)).toEqual([
    row("0xaa", []),
    row("0xaa", [3], "0x44"),
  ])
  expect(reopened.cleanup(1, 0)).toBe(1)
  expect([...reopened.iterateState(loading)]).toEqual([])
  expect(reopened.cleanup(1, 0)).toBe(1)
  expect(reopened.cleanup(1, 0)).toBe(0)
})

test("an oversized violation retains its identity and status alongside other results", () => {
  const fixture = openFixture()
  const initial = coldStart(fixture.repo, [row("0xaa", [1])])
  const best = next(base, 2)
  const oversized: StagedResult = {
    ...result,
    checkId: "oversized",
    outcome: {
      kind: "evaluated",
      status: "error",
      message: "Large diagnostic",
      fingerprint: hash(42),
      details: "é".repeat(MAX_FRAME_BYTES / 2),
    },
  }
  const committed = fixture.repo.commitTransition({
    expected: initial,
    anchor: base,
    best: head(best),
    finalized: base,
    path: [edge(head(base), best, [row("0xaa", [1])])],
    changes: [row("0xaa", [2])],
    results: [
      oversized,
      {
        ...result,
        checkId: "migration",
        branch: "a".repeat(MAX_FRAME_BYTES),
        outcome: {
          kind: "deferred",
          migrationId: "pending",
          reason: "\0".repeat(200_000),
        },
      },
      result,
    ],
  })

  const repo = fixture.reopen()
  expect(repo.readCheckpoint()).toEqual(committed)
  expect(snapshot(repo)).toEqual([row("0xaa", [2])])
  expect(pending(repo)).toMatchObject([
    {
      kind: "result",
      checkId: oversized.checkId,
      runtime: oversized.runtime,
      block: { hash: best.hash, number: best.number },
      branch: oversized.branch,
      outcome: {
        kind: "evaluated",
        status: "error",
        message: "Large diagnostic",
        fingerprint: hash(42),
        details: { omitted: "Frame size limit" },
      },
    },
    {
      kind: "result",
      checkId: "migration",
      branch: expect.any(String),
      outcome: {
        kind: "deferred",
        migrationId: "pending",
        reason: `${"\0".repeat(16_384)}… [truncated]`,
      },
    },
    { kind: "result", checkId: result.checkId, outcome: result.outcome },
  ])
})

test("activation and transition failures preserve the prior durable state, including queued frames", async () => {
  const fixture = openFixture()
  const initial = coldStart(fixture.repo, [row("0xaa", [1])])
  const best = next(base, 2)
  const generation = load(fixture.repo, best, [
    row("0xaa", [2]),
    row("0xbb", [3]),
  ])
  const invalid = { ...result, checkId: "invalid check ID" }
  const path = [edge(head(base), best, [row("0xaa", [1])])]
  expect(() =>
    fixture.repo.activateGeneration({
      expected: initial,
      best: head(best),
      finalized: base,
      generation,
      path,
      changes: [],
      results: [result, invalid],
      observations: [observation(12)],
    }),
  ).toThrowErrorMatchingSnapshot()
  let repo = fixture.reopen()
  expect(repo.readCheckpoint()).toEqual(initial)
  expect(snapshot(repo)).toEqual([row("0xaa", [1])])
  expect(repo.readObservations()).toEqual(new Map())
  expect(pending(repo)).toEqual([])

  const committed = repo.commitTransition({
    expected: initial,
    anchor: base,
    path,
    best: head(best),
    finalized: base,
    changes: [row("0xaa", [2])],
    observations: [observation(null)],
    results: [result],
  })
  const successor = next(best, 3)
  expect(() =>
    repo.commitTransition({
      expected: committed,
      anchor: best,
      best: head(successor),
      finalized: base,
      path: [
        edge(head(best), successor, [row("0xaa", [2])], [observation(null)]),
      ],
      changes: [row("0xaa", null)],
      observations: [observation(13)],
      results: [invalid],
    }),
  ).toThrowErrorMatchingSnapshot()
  repo = fixture.reopen()

  // The failed activation left a complete, unowned generation beside the active checkpoint.
  const stop = new AbortController()
  const retry = downloadGeneration(
    repo,
    {
      block: successor,
      signal: stop.signal,
      snapshot() {
        throw new Error("Cancelled retry requested chain state")
      },
    },
    watches,
    1,
  )
  stop.abort()
  await expect(retry).rejects.toMatchObject({ kind: "cancelled" })
  repo = fixture.reopen()
  expect([...repo.iterateState(generation)]).toHaveLength(1)
  expect(repo.cleanupInactiveGeneration(1)).toBe(1)
  expect(repo.cleanupInactiveGeneration(1)).toBe(1)
  expect(repo.cleanupInactiveGeneration(1)).toBe(0)
  expect(repo.readCheckpoint()).toEqual(committed)
  expect(snapshot(repo)).toEqual([row("0xaa", [2])])
  expect(repo.readObservations()).toEqual(
    new Map([["issuance-migration", { started: null }]]),
  )
  expect(repo.findRollback(successor.hash)).toBeUndefined()
  expect([...(repo.findRollback(best.hash)?.undo ?? [])]).toEqual([
    row("0xaa", [1]),
  ])
  const replay = pending(repo)
  expect(replay).toHaveLength(1)
  expect(replay[0]).toMatchObject({
    sequence: committed.sequence,
    observedAt: result.observedAt,
  })
})

test("reopens the WAL after the writer is killed before publishing", async () => {
  const directory = mkdtempSync(join(tmpdir(), "agent-fellow-wal-"))
  const path = join(directory, "state.sqlite")
  const module = new URL("../../src/db/state-repository.ts", import.meta.url)
    .href
  try {
    const writer = Bun.spawn(
      [
        process.execPath,
        "--eval",
        `
      import { openStateRepository } from ${JSON.stringify(module)}
      const repo = openStateRepository(${JSON.stringify(path)}, ${JSON.stringify(genesis)})
      const block = ${JSON.stringify(base)}
      const generation = repo.beginGeneration(block)
      repo.writeSnapshotBatch(generation, [{ childTrie: null, key: "0xaa", value: Uint8Array.of(7) }])
      repo.completeGeneration(generation, block.hash)
      repo.activateGeneration({ expected: repo.readCheckpoint(), generation, finalized: block,
        best: { block, watch: ${JSON.stringify(watches)}, runtimes: [] },
        changes: [], path: [], observations: [], results: [${JSON.stringify(result)}] })
      process.kill(process.pid, "SIGKILL")
    `,
      ],
      { stdout: "ignore", stderr: "pipe" },
    )
    const exit = await writer.exited
    if (writer.signalCode !== "SIGKILL") {
      throw new Error(
        `Writer exited ${exit}: ${await new Response(writer.stderr).text()}`,
      )
    }
    const repo = openStateRepository(path, genesis)
    try {
      expect(repo.readCheckpoint()).toMatchObject({
        sequence: 1,
        active: { best: { block: base } },
      })
      expect(snapshot(repo)).toEqual([row("0xaa", [7])])
      expect(pending(repo)).toEqual([
        expect.objectContaining({
          kind: "result",
          sequence: 1,
          observedAt: result.observedAt,
        }),
      ])
    } finally {
      repo.close()
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("same-head watch refresh replaces the final undo and retains the original runtime and observations", () => {
  const fixture = openFixture()
  const repo = fixture.repo
  const original = [row("0xaa", []), row("0xbb", [4])]
  const metadata: RuntimeDescriptor = {
    blockHash: base.hash,
    codeHash: hash(70),
    metadataHash: hash(71),
    metadata: Uint8Array.of(0, 1),
    specName: "test",
    specVersion: 1,
  }
  const oldRuntime = runtimeIdentity(metadata)
  const storedMetadata = () =>
    readDatabaseSnapshot(fixture.path, (db) =>
      db
        .query<{ metadata: Uint8Array }, [typeof oldRuntime]>(
          "SELECT metadata FROM runtime_metadata WHERE id = ?",
        )
        .get(oldRuntime),
    )
  const generation = load(repo, base, original)
  const initial = repo.activateGeneration({
    expected: repo.readCheckpoint(),
    generation,
    finalized: base,
    best: head(base, watches, [oldRuntime]),
    path: [],
    changes: [],
    metadata: [metadata],
    observations: [observation(null)],
    results: [],
  })
  const best = next(base, 2)
  const oldHead = head(base, watches, [oldRuntime])
  const narrowed = head(best, {
    keys: [{ childTrie: null, key: "0xcc" }],
    mainTriePrefixes: [],
  })
  const narrowedUndo = [row("0xaa", []), row("0xbb", [4]), row("0xcc", null)]
  const committed = repo.commitTransition({
    expected: initial,
    anchor: base,
    best: narrowed,
    finalized: base,
    path: [edge(oldHead, best, narrowedUndo, [observation(null)])],
    changes: [row("0xaa", null), row("0xbb", null), row("0xcc", [8])],
    observations: [observation(7)],
    results: [result],
  })
  const expanded = head(best)
  const refresh = {
    expected: committed,
    anchor: best,
    path: [],
    best: expanded,
    finalized: base,
    changes: [row("0xdd", [6])],
    results: [result],
  }
  expect(() => repo.commitTransition(refresh)).toThrowErrorMatchingSnapshot()
  const refreshed = repo.commitTransition({
    ...refresh,
    anchor: base,
    path: [
      edge(
        oldHead,
        best,
        [...narrowedUndo, row("0xdd", null)],
        [observation(null)],
      ),
    ],
  })
  expect(refreshed.sequence).toBe(committed.sequence + 1)

  const reopened = fixture.reopen()
  const rollback = reopened.findRollback(best.hash)
  if (!rollback) throw new Error("Missing rollback link")
  expect(rollback.from).toEqual(oldHead)
  expect(rollback.observations).toEqual([observation(null)])
  expect(apply(snapshot(reopened), rollback.undo)).toEqual(apply(original, []))
  expect(reopened.cleanup(5, 0)).toBe(0)
  expect(storedMetadata()?.metadata).toEqual(metadata.metadata)
  expect(reopened.advanceFinality(refreshed, best).sequence).toBe(
    refreshed.sequence,
  )
  expect(reopened.findRollback(best.hash)).toBeUndefined()
  while (reopened.cleanup(2, 0)) {
    /* Drain bounded cleanup. */
  }
  expect(storedMetadata()).toBeNull()
  expect(reopened.outbox.pending(10)).toHaveLength(2)
})

test("rollback validation agrees on skipped heights and adjacent parents at commit and recovery", () => {
  const { repo } = openFixture()
  const expected = coldStart(repo)
  const child = next(base, 2)
  const skipped = next(child, 3)
  const commit = (link: StagedRollback) =>
    repo.commitTransition({
      expected,
      best: head(link.to),
      anchor: base,
      finalized: base,
      path: [link],
      changes: [],
      results: [],
    })
  for (const link of [
    edge(head(base), skipped, []),
    edge(head(base), { ...child, parentHash: hash(77) }, [], [], "net"),
    edge(head(base), { ...skipped, parentHash: base.hash }, [], [], "net"),
  ]) {
    expect(() => commit(link)).toThrowErrorMatchingInlineSnapshot(
      `"Rollback link conflicts with its block parent"`,
    )
    expect(() =>
      rollbackFrom({ findRollback: () => link }, link.to, base),
    ).toThrow(UnusableRollback)
  }
  commit(edge(head(base), child, [], [], "net"))
  expect(rollbackFrom(repo, child, base).from.block).toEqual(base)
  expect(() =>
    rollbackFrom(repo, { ...child, stateRoot: hash(78) }, base),
  ).toThrow(UnusableRollback)
  expect(() =>
    rollbackFrom(repo, child, { ...base, stateRoot: hash(79) }),
  ).toThrow(UnusableRollback)
})

test("rebases finality inside a net transition with newer undo and can then fork from the rebased boundary", () => {
  const fixture = openFixture()
  let repo = fixture.repo
  const first = next(base, 2)
  const inside = next(first, 3)
  const target = next(inside, 4)
  const best = next(target, 5)
  const targetGeneration = load(repo, target, [row("0xaa", [3])])
  const initial = repo.activateGeneration({
    expected: repo.readCheckpoint(),
    generation: targetGeneration,
    best: head(target),
    finalized: base,
    changes: [],
    observations: [],
    results: [result],
    path: [edge(head(base), target, [row("0xaa", null)], [], "net")],
  })
  const advanced = repo.commitTransition({
    expected: initial,
    best: head(best),
    anchor: target,
    finalized: base,
    path: [edge(head(target), best, [row("0xaa", [3])])],
    changes: [row("0xaa", [4])],
    results: [result],
  })
  expect(() =>
    repo.advanceFinality(advanced, inside),
  ).toThrowErrorMatchingSnapshot()
  expect(repo.readCheckpoint()).toEqual(advanced)
  const rebased = repo.advanceFinality(
    advanced,
    inside,
    edge(head(inside), target, [row("0xaa", [])], [], "direct"),
  )
  expect(rebased.sequence).toBe(advanced.sequence)
  expect(() =>
    repo.advanceFinality(rebased, { ...inside, hash: hash(99) }),
  ).toThrowErrorMatchingSnapshot()
  expect(() =>
    repo.commitTransition({
      expected: advanced,
      best: head(best),
      anchor: best,
      finalized: base,
      path: [],
      changes: [],
      results: [],
    }),
  ).toThrowErrorMatchingSnapshot()

  repo = fixture.reopen()
  expect(repo.readCheckpoint()).toEqual(rebased)
  const storedNewer = repo.findRollback(best.hash)
  const storedRebase = repo.findRollback(target.hash)
  if (!storedNewer || !storedRebase)
    throw new Error("Expected both rollback links")
  const targetState = apply(snapshot(repo), storedNewer.undo)
  expect(targetState).toEqual([row("0xaa", [3])])
  expect(apply(targetState, storedRebase.undo)).toEqual([row("0xaa", [])])
  const other = next(inside, 6)
  const orphans = [...repo.iterateRetractableResults()].map(({ id }) => id)
  repo.commitTransition({
    expected: rebased,
    best: head(other),
    anchor: inside,
    finalized: inside,
    path: [edge(head(inside), other, [row("0xaa", []), row("0xbb", null)])],
    changes: [row("0xaa", null), row("0xbb", [23])],
    orphans,
    results: [result],
  })
  expect(snapshot(repo)).toEqual([row("0xbb", [23])])
  expect(repo.findRollback(best.hash)).toBeUndefined()
  expect(pending(repo).map(({ kind }) => kind)).toEqual([
    "result",
    "result",
    "correction",
    "correction",
    "result",
  ])
})

test("a replacement generation retracts acknowledged and pending results while keeping the common ancestor", async () => {
  const fixture = openFixture()
  let repo = fixture.repo
  const initial = coldStart(repo)
  const common = next(base, 2)
  const left = next(common, 3)
  const right = next(common, 4)
  const advance = (
    from: BlockRef,
    to: BlockRef,
    expected: ReturnType<StateRepository["readCheckpoint"]>,
  ) =>
    repo.commitTransition({
      expected,
      best: head(to),
      anchor: from,
      finalized: base,
      path: [edge(head(from), to, [])],
      changes: [],
      results: [result],
    })
  const shared = advance(base, common, initial)
  const original = advance(common, left, shared)
  const [sharedFrame, firstLeft] = repo.outbox.pending(2)
  if (!sharedFrame || !firstLeft) throw new Error("Missing pending results")
  expect(repo.outbox.acknowledge(firstLeft.id)).toBe(true)
  expect(repo.outbox.acknowledge(firstLeft.id)).toBe(false)
  const refresh = {
    expected: original,
    best: head(left),
    anchor: left,
    finalized: base,
    path: [],
    changes: [],
    results: [result],
  }
  expect(() =>
    repo.commitTransition({ ...refresh, orphans: [sharedFrame.id] }),
  ).toThrowErrorMatchingSnapshot()
  const refreshed = repo.commitTransition(refresh)
  const [secondLeft] = repo.outbox.pending(1, firstLeft)
  if (!secondLeft) throw new Error("Missing refreshed result")
  const ancestry = (tip: BlockRef) =>
    new TargetAncestry(
      tip,
      {
        async headerAt(hash) {
          if (hash === common.hash) return common
          throw new Error("Unexpected historical read")
        },
      },
      AbortSignal.timeout(1000),
    )
  if (!refreshed.active) throw new Error("Missing checkpoint")
  const firstFork = await planRollback(repo, refreshed.active, ancestry(right))
  expect(firstFork.anchor.block).toEqual(common)
  expect(firstFork.reverse.map((edge) => edge.to)).toEqual([left])
  expect(firstFork.orphans).toEqual([firstLeft.id, secondLeft.id])
  const shorter = await planRollback(repo, refreshed.active, ancestry(common))
  expect(shorter.anchor.block).toEqual(common)
  expect(shorter.orphans).toEqual(firstFork.orphans)
  const foreignBase = { ...base, hash: hash(77) }
  await expect(
    planRollback(repo, refreshed.active, ancestry(foreignBase)),
  ).rejects.toMatchObject({ kind: "incomplete" })
  expect(repo.readCheckpoint()).toEqual(refreshed)
  const generation = load(repo, right, [])
  const switched = repo.activateGeneration({
    expected: refreshed,
    best: head(right),
    finalized: base,
    generation,
    path: [edge(head(base), right, [], [], "net")],
    changes: [],
    observations: [observation(null)],
    orphans: firstFork.orphans,
    results: [result],
    syncEvent: { reason: "fork-rebuild", from: base, to: right },
  })
  repo = fixture.reopen()
  expect(repo.readObservations()).toEqual(
    new Map([["issuance-migration", { started: null }]]),
  )
  while (repo.cleanup(1, 0)) {
    /* Drain retired generation and diagnostics. */
  }
  const replay = pending(repo)
  expect(replay.map(({ kind }) => kind)).toEqual([
    "result",
    "result",
    "correction",
    "correction",
    "result",
  ])
  expect(replay[2]).toMatchObject({ orphanedResultId: firstLeft.id })
  expect(replay[3]).toMatchObject({ orphanedResultId: secondLeft.id })
  const [rightFrame] = [...repo.iterateRetractableResults(common.number)]
  if (!rightFrame) throw new Error("Missing replacement result")
  expect([...repo.iterateRetractableResults()].map(({ id }) => id)).toEqual([
    sharedFrame.id,
    rightFrame.id,
  ])
  if (!switched.active) throw new Error("Missing switched checkpoint")
  const secondFork = await planRollback(repo, switched.active, ancestry(left))
  expect(secondFork.anchor.block).toEqual(base)
  expect(secondFork.reverse.map((edge) => edge.kind)).toEqual(["net"])
  expect(secondFork.orphans).toEqual([rightFrame.id])
  const restored = repo.commitTransition({
    expected: switched,
    best: head(left),
    anchor: base,
    finalized: base,
    path: [edge(head(base), left, [], [], "net")],
    changes: [],
    orphans: secondFork.orphans,
    results: [result],
  })
  const [newLeft] = [...repo.iterateRetractableResults(common.number)]
  if (!newLeft) throw new Error("Missing reselected result")
  expect(newLeft.id).not.toBe(firstLeft.id)
  expect(newLeft.id).not.toBe(secondLeft.id)
  expect(restored.sequence).toBe(switched.sequence + 1)
})

test("reopens a migration progress window and restores its baseline on a fork", () => {
  const fixture = openFixture()
  const initial = coldStart(fixture.repo)
  const common = next(base, 2)
  const left = next(common, 3)
  const right = next(common, 4)
  const id = "balances"
  const phase = {
    kind: "running" as const,
    id,
    startedAt: null,
    progress: "initial",
  }
  const baseline = observeMigration(phase, common, 100, null, false)
  const record = { id, observation: { state: baseline } }
  const first = fixture.repo.commitTransition({
    expected: initial,
    best: head(common),
    anchor: base,
    finalized: base,
    path: [edge(head(base), common, [], [{ id, observation: null }])],
    observations: [record],
    changes: [],
    results: [],
  })
  const repo = fixture.reopen()
  const read = () => migrationStateSchema.parse(repo.readObservations().get(id))
  const progress = observeMigration(
    { ...phase, progress: "moved" },
    left,
    110,
    read(),
    true,
  )
  const second = repo.commitTransition({
    expected: first,
    best: head(left),
    anchor: common,
    finalized: base,
    path: [edge(head(common), left, [], [record])],
    observations: [{ id, observation: { state: progress } }],
    changes: [],
    results: [],
  })
  expect(read().progressSince).toBe(110)
  const restored = repo.findRollback(left.hash)?.observations[0]
  const replacement = observeMigration(
    phase,
    right,
    112,
    migrationStateSchema.parse(restored?.observation?.state),
    true,
  )
  const comparison = migrationProgress(replacement, 10)
  if ("kind" in comparison)
    throw new Error("Expected a known progress deadline")
  const outcome = assertionOutcome(migrationProgressCheck.level, comparison)
  repo.commitTransition({
    expected: second,
    best: head(right),
    anchor: common,
    finalized: base,
    path: [edge(head(common), right, [], [record])],
    observations: [{ id, observation: { state: replacement } }],
    changes: [],
    results: [{ ...result, checkId: "migration-progress", outcome }],
  })
  expect(read()).toEqual(observeMigration(phase, right, 112, baseline, true))
  expect(outcome).toMatchObject({
    status: "warning",
    details: { elapsedMs: 12 },
  })
})
