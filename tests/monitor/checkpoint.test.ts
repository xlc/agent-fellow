import { expect, spyOn, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AccountId, Blake2256 } from "@polkadot-api/substrate-bindings"
import { getTypedCodecs } from "polkadot-api"
import { assetHub } from "../../.papi/descriptors/dist/index.js"
import { parachainMessageQueue } from "../../checks/shared/message-queue.ts"
import {
  accountConsumerReferences,
  accountExistenceReferences,
} from "../../checks/shared/system.ts"
import { openStateSource } from "../../src/chain/client.ts"
import { StorageCodecs } from "../../src/chain/codecs.ts"
import { bytes, fromHex, toHex } from "../../src/chain/rpc.ts"
import type {
  Hex,
  StateSource,
  StorageChange,
  WatchPlan,
} from "../../src/chain/source.ts"
import { ChainError } from "../../src/chain/source.ts"
import { monitorConfig, validateConfig } from "../../src/config.ts"
import type { MonitorFrame } from "../../src/core/protocol.ts"
import {
  openStateRepository,
  type StateRepository,
} from "../../src/db/state-repository.ts"
import {
  invariantId,
  type LoadedInvariant,
} from "../../src/invariants/definition.ts"
import { expect as invariantExpect } from "../../src/invariants/expect.ts"
import { MonitorTransitions } from "../../src/monitor/checkpoint.ts"
import { EventScanner } from "../../src/monitor/event-scanner.ts"
import type { HeadRun } from "../../src/monitor/head-buffer.ts"
import { followSelectedHeads } from "../../src/monitor/main.ts"
import { MonitorOutput } from "../../src/monitor/output.ts"
import { StateStore } from "../../src/monitor/state-store.ts"
import { assetHubStorage } from "../../src/runtime/asset-hub-storage.ts"
import { InvariantRegistry } from "../../src/runtime/registry.ts"
import { type FixtureBlock, RpcFixture } from "../chain/rpc-fixture.ts"
import { accounts, row } from "../reactive/fixture.ts"

const empty = { keys: [], mainTriePrefixes: [] }
function sumCheck(
  prefix: Hex = "0xaa",
  limit = 1_000n,
  observation: string = prefix,
): LoadedInvariant {
  return {
    reference: { id: "sum", module: "/fixture", category: "general" },
    definition: {
      revision: "1",
      level: "error",
      declare: () => ({
        controls: empty,
        data: { keys: [], mainTriePrefixes: [prefix] },
        select: () => ({
          kind: "run",
          key: "stable",
          observation,
          build({ storage, computed }) {
            const total = storage
              .map({ ...accounts, prefix })
              .sum("sum", BigInt)
            return computed("result", () =>
              invariantExpect(total.get()).toBeLessThan(limit, {
                details: { total: String(total.get()) },
              }),
            )
          },
        }),
      }),
    },
  }
}
const sum = sumCheck()
async function waitForHead(
  source: StateSource,
  kind: "best" | "finalized",
  hash: Hex,
  signal: AbortSignal,
) {
  for await (const event of source.heads(signal))
    if (event.kind === kind && event.block.hash === hash) return
  throw new Error("Fixture head stream ended")
}

function configuration(node: RpcFixture) {
  const cfg = validateConfig(
    {
      chains: [
        {
          genesis: node.base.hash,
          label: "fixture",
          rpc: "ws://localhost",
          monitor: {
            invariants: [
              {
                module: sum.reference.module,
                checks: [{ id: sum.reference.id }],
              },
            ],
          },
        },
      ],
    },
    ".",
  )
  const [chain] = cfg.chains
  if (!chain) throw new Error("Missing test configuration")
  return monitorConfig(cfg, chain)
}

function testWriter(
  repo: StateRepository,
  source: StateSource,
  node: RpcFixture,
  check = sum,
) {
  return new MonitorTransitions(
    repo,
    source,
    new InvariantRegistry([check]),
    configuration(node),
  )
}

async function prepareStartup(
  writer: MonitorTransitions,
  head: HeadRun["head"],
  pin: HeadRun["pin"],
) {
  const commit = await writer.prepare({
    head,
    recovery: "startup",
    pin,
    check: () => pin.signal.throwIfAborted(),
  })
  if (!commit) throw new Error("Unexpected lagging head")
  return commit
}

test("scans a skipped transfer, preserves a finalized gap and reuses a returning event before finality", async () => {
  const node = new RpcFixture()
  const first = node.block(2, node.base)
  const gap = node.block(3, first)
  const transfer = node.block(4, gap)
  const left = node.block(5, transfer)
  const right = node.block(6, gap)
  const signal = AbortSignal.timeout(5000)
  const source = await openStateSource(
    { provider: node.provider, expectedGenesisHash: node.base.hash },
    signal,
  )
  const repo = openStateRepository(":memory:", node.base.hash)
  const read = spyOn(source, "nativeTransfers").mockImplementation(
    async (block) => {
      if (block.hash === gap.hash)
        throw new ChainError("unavailable", "Fixture state was pruned")
      if (block.hash !== transfer.hash) return []
      return ["41", "42", "43"].map((amount, index) => ({
        amount,
        index,
        from: "Alice",
        to: "Bob",
        phase: { type: "Initialization" },
      }))
    },
  )
  const writer = new MonitorTransitions(
    repo,
    source,
    new InvariantRegistry([sum]),
    {
      ...configuration(node),
      largeTransferMinimum: "42",
    },
  )
  const scanner = new EventScanner(repo, source, "42")
  async function select(block: FixtureBlock) {
    node.select(block)
    await waitForHead(source, "best", block.hash, signal)
    await source.withBlock(block.hash, signal, async (pin) => {
      const commit = await writer.prepare({
        head: source.getBestObservation(),
        recovery: "head-gap",
        check: () => pin.signal.throwIfAborted(),
        pin,
      })
      if (!commit) throw new Error("Unexpected lagging head")
      commit()
    })
  }
  try {
    for (const block of [first, gap, transfer, left, right])
      node.announce(block)
    await select(first)
    await scanner.scan(signal)
    await select(left)
    for (let i = 0; i < 4; i++) await scanner.scan(signal)
    const match = repo.events.read(transfer.hash)
    expect(match?.matches.map(({ amount }) => amount)).toEqual(["42", "43"])
    expect(match?.live).toBe(false)
    await select(right)
    expect(repo.events.read(transfer.hash)?.branch).toBe("orphaned")
    await select(left)
    await scanner.scan(signal)
    expect(repo.events.read(transfer.hash)).toEqual(match)
    expect(
      read.mock.calls.filter(([block]) => block.hash === transfer.hash),
    ).toHaveLength(1)
    node.finalize(left, [right])
    await waitForHead(source, "finalized", left.hash, signal)
    await writer.advanceFinality(source.getFinalizedHead(), signal)
    expect(repo.events.progress()?.through).toBe(left.number)
    expect(repo.events.read(left.hash)).toBeUndefined()
    expect(repo.events.dueGap(Number.MAX_SAFE_INTEGER)).toMatchObject({
      height: gap.number,
      error: "unavailable",
    })
    const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 31_000)
    try {
      await scanner.scan(signal)
      await scanner.scan(signal)
      expect(repo.events.dueGap(Number.MAX_SAFE_INTEGER)).toBeUndefined()
      expect(
        read.mock.calls.filter(([block]) => block.hash === gap.hash),
      ).toHaveLength(2)
    } finally {
      clock.mockRestore()
    }
    expect(repo.events.read(transfer.hash)?.branch).toBe("finalized")
  } finally {
    writer.dispose()
    repo.close()
    source.close()
  }
})

test.each(["direct", "net"] as const)(
  "same-block restart reads only added watches and preserves the %s rollback edge",
  async (kind) => {
    const node = new RpcFixture()
    node.base.tries.get(null)?.set("0xaa0001", "0x02")
    const mid = node.block(2, node.base)
    const tip = node.block(3, kind === "direct" ? node.base : mid, {
      "0xaa0001": "0x09",
      "0xaa0003": "0x05",
      "0xbb0002": "0x07",
    })
    const signal = AbortSignal.timeout(5000)
    const source = await openStateSource(
      { provider: node.provider, expectedGenesisHash: node.base.hash },
      signal,
    )
    const dir = await mkdtemp(join(tmpdir(), "fellow-warm-"))
    const path = join(dir, "monitor.sqlite")
    let repo = openStateRepository(path, node.base.hash)
    let writer = testWriter(repo, source, node)
    function reopen(check: LoadedInvariant) {
      writer.dispose()
      repo.close()
      repo = openStateRepository(path, node.base.hash)
      writer = testWriter(repo, source, node, check)
    }
    const requests: WatchPlan[] = []
    const feed = spyOn(source, "writesAt")
    async function start(incomplete = false) {
      const head = source.getBestObservation()
      requests.length = 0
      return source.withBlock(head.block.hash, signal, async (pin) => {
        const commit = await prepareStartup(writer, head, {
          ...pin,
          async *snapshot(watch) {
            requests.push(watch)
            for await (const event of pin.snapshot(watch)) {
              if (incomplete && event.kind === "complete") return
              yield event
            }
          },
        })
        return commit()
      })
    }
    function lastOutcome() {
      const result = repo.outbox.pending(20).at(-1)
      if (!result) throw new Error("Missing result")
      return JSON.parse(new TextDecoder().decode(result.frame)).outcome
    }
    try {
      const initial = await start()
      reopen(sumCheck("0xaa", 1n))
      await start()
      expect(requests).toEqual([])
      expect(lastOutcome()).toMatchObject({
        status: "error",
        details: { total: "2" },
      })
      if (kind === "net") node.announce(mid)
      node.announce(tip)
      node.select(tip)
      await waitForHead(source, "best", tip.hash, signal)
      await start()
      expect(requests.map((watch) => watch.mainTriePrefixes)).toEqual([
        ["0xaa"],
      ])
      reopen(sum)
      const commit = spyOn(repo, "commitTransition")
      await start()
      expect(commit.mock.calls[0]?.[0]).toMatchObject({
        anchor: { hash: tip.hash },
        path: [],
        changes: [],
      })
      commit.mockRestore()
      expect(requests).toEqual([])
      expect(lastOutcome()).toMatchObject({
        status: "ok",
        details: { total: "14" },
      })
      reopen(sumCheck("0xaa", 1_000n, "resampled"))
      await start()
      expect(requests).toEqual([])
      expect(repo.readObservations()).toEqual(new Map([["sum", "resampled"]]))
      expect(repo.findRollback(tip.hash)?.observations).toEqual([
        { id: "sum", observation: { state: "0xaa" } },
      ])
      reopen(sumCheck("0xbb"))
      const checkpoint = repo.readCheckpoint()
      const pending = repo.outbox.pending(10)
      await expect(start(true)).rejects.toMatchObject({ kind: "incomplete" })
      const failed = spyOn(repo, "commitTransition").mockImplementationOnce(
        () => {
          throw new Error("injected commit failure")
        },
      )
      try {
        await expect(start()).rejects.toThrow("injected commit failure")
      } finally {
        failed.mockRestore()
      }
      expect(repo.readCheckpoint()).toEqual(checkpoint)
      expect(repo.outbox.pending(10)).toEqual(pending)
      const { active } = await start()
      if (!active) throw new Error("Missing refreshed checkpoint")
      expect(initial.active?.generation).toBe(active.generation)
      expect(requests.map((w) => w.mainTriePrefixes)).toEqual([["0xbb"]])
      expect<StorageChange[]>([
        ...repo.iterateState(active.generation),
      ]).toEqual([{ ...row(2, 7), key: "0xbb0002" }])
      expect(lastOutcome()).toMatchObject({
        status: "ok",
        details: { total: "7" },
      })
      const edge = repo.findRollback(tip.hash)
      if (!edge) throw new Error("Missing refreshed edge")
      expect(edge.kind).toBe(kind)
      expect(edge.from.block.hash).toBe(node.base.hash)
      const undo = [...edge.undo]
      // The tip-only aa0003 disappeared with its watch. It already matches the edge source.
      expect(undo).toEqual([row(1, 2), { ...row(2, null), key: "0xbb0002" }])
      const rollback = new StateStore(repo.iterateState(active.generation))
      rollback.applyTransition(undo)
      expect([
        ...rollback.scanPrefix({ childTrie: null, prefix: "0x" }),
      ]).toEqual([row(1, 2)])
      expect(edge.observations).toEqual([
        { id: "sum", observation: { state: "0xaa" } },
      ])
      reopen(sum)
      const beforeLag = repo.readCheckpoint()
      const receipts = repo.outbox.pending(30)
      for (const ancestor of kind === "net" ? [node.base, mid] : [node.base]) {
        node.select(ancestor)
        await waitForHead(source, "best", ancestor.hash, signal)
        await source.withBlock(ancestor.hash, signal, async (pin) => {
          expect(
            await writer.prepare({
              head: source.getBestObservation(),
              recovery: "startup",
              check: () => pin.signal.throwIfAborted(),
              pin,
            }),
          ).toBeUndefined()
        })
      }
      expect(repo.readCheckpoint()).toEqual(beforeLag)
      expect(repo.outbox.pending(30)).toEqual(receipts)
      const sibling = node.block(4, node.base, { "0xaa0001": "0x02" })
      node.announce(sibling)
      node.select(sibling)
      await waitForHead(source, "best", sibling.hash, signal)
      await start()
      expect(requests.map((w) => w.mainTriePrefixes)).toEqual([["0xaa"]])
      expect<StorageChange[]>([
        ...repo.iterateState(active.generation),
      ]).toEqual([row(1, 2)])
      expect(feed).not.toHaveBeenCalled()
      node.finalize(sibling, [tip])
      await waitForHead(source, "finalized", sibling.hash, signal)
      await writer.advanceFinality(source.getFinalizedHead(), signal)
      const lagging = new RpcFixture()
      const peer = await openStateSource(
        { provider: lagging.provider, expectedGenesisHash: repo.genesis },
        signal,
      )
      const restarted = testWriter(repo, peer, node)
      const resume = (recovery: HeadRun["recovery"]) => {
        const head = peer.getBestObservation()
        return peer.withBlock(head.block.hash, signal, async (pin) => {
          const snapshot = spyOn(pin, "snapshot")
          const commit = await restarted.prepare({
            head,
            recovery,
            check: () => pin.signal.throwIfAborted(),
            pin,
          })
          const checkpoint = commit?.()
          expect(snapshot).not.toHaveBeenCalled()
          return checkpoint
        })
      }
      try {
        expect(await resume("startup")).toBeUndefined()
        expect(repo.readCheckpoint().active?.finalized.hash).toBe(sibling.hash)
        lagging.blocks.set(sibling.hash, sibling)
        lagging.announce(sibling)
        lagging.select(sibling)
        await waitForHead(peer, "best", sibling.hash, signal)
        expect((await resume(null))?.active?.best.block.hash).toBe(sibling.hash)
        expect(lastOutcome()).toMatchObject({ details: { total: "2" } })
      } finally {
        restarted.dispose()
        peer.close()
      }
    } finally {
      feed.mockRestore()
      writer.dispose()
      repo.close()
      source.close()
      await rm(dir, { recursive: true, force: true })
    }
  },
)

test("typed account and queue checks follow a replacement best head after reopening SQLite", async () => {
  const node = new RpcFixture()
  const metadata = await assetHub.getMetadata()
  const reference = { metadata, metadataHash: toHex(Blake2256(metadata)) }
  const codecs = new StorageCodecs()
  const keys = codecs.get(reference, "System", "Account")
  const { query } = await getTypedCodecs(assetHub)
  const codec = query.System.Account.value
  const upgradeKey = codecs.get(reference, "System", "LastRuntimeUpgrade").key()
  const applied = toHex(
    query.System.LastRuntimeUpgrade.value.enc({
      spec_name: "fixture",
      spec_version: node.base.version,
    }),
  )
  const key = (i: number) =>
    keys.key(AccountId().dec(new Uint8Array(32).fill(i)))
  const account = (
    free: bigint,
    providers: number,
    consumers: number,
    sufficients: number,
  ) =>
    toHex(
      codec.enc({
        nonce: 0,
        consumers,
        providers,
        sufficients,
        data: { free, reserved: 1n, frozen: 0n, flags: 0n },
      }),
    )
  const books = codecs.get(reference, "MessageQueue", "BookStateFor")
  const pages = codecs.get(reference, "MessageQueue", "Pages")
  const head = codecs.get(reference, "MessageQueue", "ServiceHead").key()
  const queue = (
    id: number,
    messages: bigint,
    remaining: readonly number[],
  ) => {
    const origin = { type: "Sibling", value: id } as const
    return {
      [head]: toHex(query.MessageQueue.ServiceHead.value.enc(origin)),
      [books.key(origin)]: toHex(
        query.MessageQueue.BookStateFor.value.enc({
          begin: 0,
          end: remaining.length,
          count: remaining.length,
          ready_neighbours: { prev: origin, next: origin },
          message_count: messages,
          size: 0n,
        }),
      ),
      ...Object.fromEntries(
        remaining.map(
          (count, index) =>
            [
              pages.key(origin, index),
              toHex(
                query.MessageQueue.Pages.value.enc({
                  remaining: count,
                  remaining_size: 0,
                  first_index: 0,
                  first: 0,
                  last: 0,
                  heap: new Uint8Array(),
                }),
              ),
            ] as const,
        ),
      ),
    }
  }
  const baseQueue = queue(1, 3n, [3])
  const rightQueue = queue(2, 4n, [1, 3])
  const baseState = node.base.tries.get(null)
  if (!baseState) throw new Error("Missing fixture state")
  baseState.set(key(1), account(2n, 1, 1, 0))
  for (const [key, value] of Object.entries(baseQueue))
    baseState.set(bytes(key), value)
  const left = node.block(2, node.base, {
    [key(1)]: account(8n, 0, 1, 1),
    [key(2)]: account(5n, 0, 0, 0),
    ...queue(1, 3n, [3, 2]),
  })
  const right = node.block(3, node.base, {
    [key(2)]: account(3n, 0, 0, 1),
    ...rightQueue,
  })
  for (const block of [node.base, left, right]) {
    block.metadata = toHex(metadata)
    block.tries.get(null)?.set(upgradeKey, applied)
  }
  const accountSum = assetHubStorage.checks()("error", ({ System }) => {
    const total = System.Account.sum(({ data }) => data.free + data.reserved)
    return () => {
      const amount = total()
      return invariantExpect(amount).toBeLessThan(100n, {
        details: { total: String(amount) },
      })
    }
  })
  const registry = new InvariantRegistry(
    Object.entries({
      accountSum,
      accountExistenceReferences,
      accountConsumerReferences,
      messageQueueIntegrity: parachainMessageQueue,
    }).map(([name, definition]) => ({
      definition: { ...definition, chains: [node.base.hash] },
      reference: {
        id: invariantId(name),
        module: "/fixture",
        category: "general",
      },
    })),
  )
  const signal = AbortSignal.timeout(5000)
  const source = await openStateSource(
    { provider: node.provider, expectedGenesisHash: node.base.hash },
    signal,
  )
  const directory = await mkdtemp(join(tmpdir(), "fellow-papi-fork-"))
  const path = join(directory, "monitor.sqlite")
  let repo = openStateRepository(path, node.base.hash)
  let writer = new MonitorTransitions(
    repo,
    source,
    registry,
    configuration(node),
  )

  async function apply(block: FixtureBlock, recovery: HeadRun["recovery"]) {
    const head = source.getBestObservation()
    expect(head.block.hash).toBe(block.hash)
    await source.withBlock(block.hash, signal, async (pin) => {
      const commit = await writer.prepare({
        head,
        recovery,
        pin,
        check: () => pin.signal.throwIfAborted(),
      })
      if (!commit) throw new Error("Unexpected lagging head")
      expect(commit().active?.best.block.hash).toBe(block.hash)
    })
    const rows = block.tries.get(null)
    if (!rows) throw new Error("Missing fixture state")
    const accountPrefix = keys.prefix()
    const accounts = [...rows].flatMap(([key, value]) =>
      key.startsWith(accountPrefix) ? [codec.dec(fromHex(value))] : [],
    )
    const fullTotal = accounts.reduce(
      (total, { data }) => total + data.free + data.reserved,
      0n,
    )
    const results = repo.outbox
      .pending(20)
      .map(({ frame }) => JSON.parse(new TextDecoder().decode(frame)))
      .filter(
        (frame) => frame.kind === "result" && frame.block.hash === block.hash,
      )
    const outcome = (id: string) =>
      results.find((frame) => frame.checkId === id)?.outcome
    const decodedBook = [...rows].find(([key]) =>
      key.startsWith(books.prefix()),
    )
    if (!decodedBook) throw new Error("Missing fixture queue book")
    const recorded = query.MessageQueue.BookStateFor.value.dec(
      fromHex(decodedBook[1]),
    ).message_count
    let remaining = 0n
    for (const [key, value] of rows) {
      if (!key.startsWith(pages.prefix())) continue
      remaining += BigInt(
        query.MessageQueue.Pages.value.dec(fromHex(value)).remaining,
      )
    }
    expect(outcome("message-queue-integrity")).toMatchObject({
      kind: "evaluated",
      status: remaining === recorded ? "ok" : "error",
    })
    expect(outcome("account-sum")).toMatchObject({
      kind: "evaluated",
      details: { total: String(fullTotal) },
    })
    const funded = accounts.filter(({ data }) =>
      [data.free, data.reserved, data.frozen].some(Boolean),
    )
    const unreferenced =
      funded.length -
      funded.filter(({ providers, sufficients }) => providers + sufficients > 0)
        .length
    const orphaned =
      accounts.length -
      accounts.filter(
        ({ providers, consumers }) => providers > 0 || consumers === 0,
      ).length
    expect(outcome("account-existence-references")).toMatchObject(
      unreferenced
        ? {
            kind: "evaluated",
            status: "warning",
            message: `Expected 0n, received ${unreferenced}n`,
          }
        : { kind: "evaluated", status: "ok" },
    )
    expect(outcome("account-consumer-references")).toMatchObject(
      orphaned
        ? {
            kind: "evaluated",
            status: "error",
            message: `Expected 0n, received ${orphaned}n`,
          }
        : { kind: "evaluated", status: "ok" },
    )
  }

  try {
    await apply(node.base, "startup")
    node.announce(left)
    node.select(left)
    await waitForHead(source, "best", left.hash, signal)
    await apply(left, null)
    writer.dispose()
    repo.close()
    repo = openStateRepository(path, node.base.hash)
    writer = new MonitorTransitions(repo, source, registry, configuration(node))
    node.announce(right)
    node.select(right)
    await waitForHead(source, "best", right.hash, signal)
    await apply(right, "startup")
    const active = repo.readCheckpoint().active
    if (!active) throw new Error("Missing replacement checkpoint")
    const persisted = [...repo.iterateState(active.generation)]
    expect(
      persisted
        .map(({ key }) => key)
        .filter((key) => key.startsWith(keys.prefix())),
    ).toEqual([key(2)])
    const persistedQueue = Object.fromEntries(
      persisted
        .filter(
          ({ key }) =>
            key === head ||
            key.startsWith(books.prefix()) ||
            key.startsWith(pages.prefix()),
        )
        .map(({ key, value }) => [key, value === null ? null : toHex(value)]),
    )
    expect(persistedQueue).toEqual(rightQueue)
  } finally {
    writer.dispose()
    repo.close()
    source.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("cold activation commits only the best result, with reverse state and migration evidence to finality", async () => {
  const f = new RpcFixture()
  f.base.tries.get(null)?.set("0xaa0001", "0x05")
  const mid = f.block(2, f.base, { "0xaa0002": "0x15" })
  const tip = f.block(3, mid, { "0xaa0001": "0x09", "0xaa0002": "0x04" })
  const signal = AbortSignal.timeout(3000)
  const source = await openStateSource(
    { provider: f.provider, expectedGenesisHash: f.base.hash },
    signal,
  )
  const repo = openStateRepository(":memory:", f.base.hash)
  try {
    f.announce(mid)
    f.announce(tip)
    f.select(tip)
    await waitForHead(source, "best", tip.hash, signal)
    const head = source.getBestObservation()
    const worker = testWriter(repo, source, f)
    const prepare = async (abandon: boolean) =>
      source.withBlock(head.block.hash, signal, async (pin) => {
        const activate = await prepareStartup(worker, head, pin)
        expect(repo.readCheckpoint().active).toBe(null)
        if (abandon) return
        const checkpoint = activate()
        worker.dispose()
        expect(checkpoint.active?.finalized.hash).toBe(f.base.hash)
        expect(checkpoint.active?.best.block.hash).toBe(tip.hash)
      })
    await prepare(true)
    expect(repo.outbox.pending(10)).toHaveLength(0)
    while (repo.cleanup(1, 0)) {}
    await prepare(false)
    const active = repo.readCheckpoint().active
    if (!active) throw new Error("Missing activation")
    const rows: StorageChange[] = [...repo.iterateState(active.generation)]
    expect(rows).toEqual([row(1, 9), row(2, 4)])
    const link = repo.findRollback(tip.hash)
    if (!link) throw new Error("Missing rollback")
    expect(link.kind).toBe("net")
    expect(link.observations).toEqual([{ id: "sum", observation: null }])
    const rollback = new StateStore(rows)
    rollback.applyTransition(link.undo)
    expect([
      ...rollback.scanPrefix({ childTrie: null, prefix: "0xaa" }),
    ]).toEqual([row(1, 5)])
    const frames = repo.outbox
      .pending(10)
      .map((row) => JSON.parse(new TextDecoder().decode(row.frame)))
    expect(frames).toMatchObject([
      {
        block: { hash: tip.hash },
        observedAt: head.observedAt,
        outcome: { details: { total: "13" } },
      },
    ])
    try {
      const later = f.block(4, tip, { "0xaa0003": "0x55" })
      f.announce(later)
      f.select(later)
      for await (const event of source.heads(signal)) {
        if (event.kind !== "best" || event.block.hash !== later.hash) continue
        await source.withBlock(later.hash, signal, async (pin) => {
          const commit = await worker.prepare({
            head: event,
            recovery: null,
            pin,
            check: () => pin.signal.throwIfAborted(),
          })
          if (!commit) throw new Error("Unexpected lagging head")
          commit()
        })
        break
      }
      const before = repo.readCheckpoint()
      const outbox = repo.outbox.pending(10)
      f.finalize(mid)
      await waitForHead(source, "finalized", mid.hash, signal)
      const final = source.getFinalizedHead()
      const headerAt = source.headerAt.bind(source)
      const advanceDuringAncestryRead = spyOn(source, "headerAt")
      advanceDuringAncestryRead.mockImplementationOnce(async (hash, signal) => {
        f.finalize(tip)
        await waitForHead(source, "finalized", tip.hash, signal)
        return headerAt(hash, signal)
      })
      try {
        expect(await worker.advanceFinality(final, signal)).toEqual(final)
      } finally {
        advanceDuringAncestryRead.mockRestore()
      }
      expect(repo.readCheckpoint()).toMatchObject({
        sequence: before.sequence,
        active: { best: before.active?.best, finalized: final },
      })
      expect(repo.outbox.pending(10)).toEqual(outbox)
      const state = new StateStore(repo.iterateState(active.generation))
      for (const block of [later, tip]) {
        const edge = repo.findRollback(block.hash)
        if (!edge) throw new Error("Missing rebased edge")
        state.applyTransition(edge.undo)
      }
      expect([
        ...state.scanPrefix({ childTrie: null, prefix: "0xaa" }),
      ]).toEqual([row(2, 21)])
      expect(await worker.advanceFinality(active.finalized, signal)).toEqual(
        final,
      )
      await expect(
        worker.advanceFinality({ ...final, hash: tip.hash }, signal),
      ).rejects.toThrowErrorMatchingSnapshot()
      expect(
        await worker.advanceFinality(source.getFinalizedHead(), signal),
      ).toEqual(source.getFinalizedHead())
      expect(repo.readCheckpoint().active?.finalized.hash).toBe(tip.hash)
    } finally {
      worker.dispose()
    }
  } finally {
    source.close()
    repo.close()
  }
})

test("a verified generation rebuild retains an unresolved observation through unsupported decoding and rollback", async () => {
  const node = new RpcFixture()
  const middle = node.block(2, node.base)
  const tip = node.block(3, middle)
  const signal = AbortSignal.timeout(3000)
  const source = await openStateSource(
    { provider: node.provider, expectedGenesisHash: node.base.hash },
    signal,
  )
  const repo = openStateRepository(":memory:", node.base.hash)
  async function activate(check: LoadedInvariant) {
    const worker = testWriter(repo, source, node, check)
    const head = source.getBestObservation()
    return source.withBlock(head.block.hash, signal, async (pin) => {
      const commit = await prepareStartup(worker, head, pin)
      const checkpoint = commit()
      worker.dispose()
      return checkpoint.active?.generation
    })
  }
  try {
    node.announce(middle)
    node.select(middle)
    await waitForHead(source, "best", middle.hash, signal)
    const first = await activate(sum)
    const sample = repo.readObservations()
    expect(sample).toEqual(new Map([["sum", "0xaa"]]))
    node.announce(tip)
    node.select(tip)
    await waitForHead(source, "best", tip.hash, signal)
    node.finalize(middle)
    await waitForHead(source, "finalized", middle.hash, signal)
    // Restart without the link to the previous finalized boundary.
    const missing = spyOn(repo, "findRollback").mockReturnValueOnce(undefined)
    const rebuilt = await activate({
      ...sum,
      definition: {
        ...sum.definition,
        declare: () => ({
          kind: "unsupported",
          reason: "Unavailable control layout",
        }),
      },
    })
    missing.mockRestore()
    expect(rebuilt).not.toBe(first)
    expect(repo.readObservations()).toEqual(sample)
    expect(repo.findRollback(tip.hash)?.observations).toEqual([])
  } finally {
    source.close()
    repo.close()
  }
})

test.each(["warm", "rebuild"] as const)(
  "%s fork recovery preserves the published checkpoint on failure and corrects only the orphaned fork",
  async (mode) => {
    const node = new RpcFixture()
    const left = node.block(2, node.base, { "0xaa0001": "0x04" })
    const right = node.block(3, node.base, {
      "0xaa0001": "0x09",
      "0xaa0002": "0x03",
    })
    const child = node.block(4, right, { "0xaa0002": "0x07" })
    const signal = AbortSignal.timeout(5000)
    const source = await openStateSource(
      { provider: node.provider, expectedGenesisHash: node.base.hash },
      signal,
    )
    const repo = openStateRepository(":memory:", node.base.hash)
    const registry = new InvariantRegistry([sum])
    const monitor = configuration(node)
    let worker = new MonitorTransitions(repo, source, registry, monitor)
    const go = async (block: FixtureBlock, recovery: HeadRun["recovery"]) => {
      node.select(block)
      for await (const event of source.heads(signal)) {
        if (event.kind !== "best" || event.block.hash !== block.hash) continue
        return source.withBlock(block.hash, signal, async (pin) => {
          const commit = await worker.prepare({
            head: event,
            pin,
            recovery,
            check: () => pin.signal.throwIfAborted(),
          })
          if (!commit) throw new Error("Unexpected lagging head")
          return commit()
        })
      }
      throw new Error("Source closed")
    }
    try {
      node.announce(left)
      node.announce(right)
      node.announce(child)
      await go(left, "startup")
      worker.dispose()
      worker = new MonitorTransitions(repo, source, registry, monitor)
      await go(left, "startup")
      const refreshed = repo.readCheckpoint()
      expect(refreshed.sequence).toBe(2)
      const original = repo.outbox.pending(10)
      expect(original).toHaveLength(2)
      const missing =
        mode === "rebuild"
          ? spyOn(repo, "findRollback").mockReturnValue(undefined)
          : undefined
      const fail = spyOn(
        repo,
        mode === "rebuild" ? "activateGeneration" : "commitTransition",
      ).mockImplementationOnce(() => {
        throw new Error("injected commit failure")
      })
      try {
        await expect(
          go(right, "branch-change"),
        ).rejects.toThrowErrorMatchingSnapshot()
      } finally {
        fail.mockRestore()
      }
      expect(repo.readCheckpoint()).toEqual(refreshed)
      expect(repo.outbox.pending(10)).toEqual(original)
      const replacement = await go(right, "branch-change")
      missing?.mockRestore()
      expect(
        replacement.active?.generation === refreshed.active?.generation,
      ).toBe(mode === "warm")
      await go(child, null)
      const frames = repo.outbox
        .pending(20)
        .map((row) => JSON.parse(new TextDecoder().decode(row.frame)))
      expect(frames.map((f) => f.kind)).toEqual([
        "result",
        "result",
        "correction",
        "correction",
        "result",
        "result",
      ])
      expect(
        frames
          .slice(2, 4)
          .map((f) => f.orphanedResultId)
          .sort(),
      ).toEqual(original.map((r) => r.id).sort())
      expect(frames.slice(4).map((f) => f.outcome.details.total)).toEqual([
        "12",
        "7",
      ])
      const active = repo.readCheckpoint().active
      if (!active) throw new Error("Missing checkpoint")
      const raw = new StateStore(repo.iterateState(active.generation))
      expect([...raw.scanPrefix({ childTrie: null, prefix: "0xaa" })]).toEqual([
        row(2, 7),
      ])
      for (const block of [child, right]) {
        const link = repo.findRollback(block.hash)
        if (!link) throw new Error("Missing reverse edge")
        raw.applyTransition(link.undo)
      }
      expect([...raw.scanPrefix({ childTrie: null, prefix: "0xaa" })]).toEqual(
        [],
      )
    } finally {
      worker.dispose()
      repo.close()
      source.close()
    }
  },
)

test("an oscillating check commits an error beside a healthy sum and rebuilds at the next head", async () => {
  const node = new RpcFixture()
  node.base.tries.get(null)?.set("0xaa0001", "0x01")
  const next = node.block(2, node.base, { "0xaa0001": "0x05" })
  const unstable: LoadedInvariant = {
    reference: { ...sum.reference, id: "feedback" },
    definition: {
      revision: "1",
      level: "error",
      declare: () => ({
        controls: empty,
        data: { keys: [], mainTriePrefixes: ["0xaa"] },
        select: () => ({
          kind: "run",
          key: "stable",
          build({ storage, computed }) {
            const total: { get(): bigint } = storage
              .map(accounts)
              .sum("feedback", (value): bigint => {
                if (value !== 1) return BigInt(value)
                try {
                  return total.get() === 1n ? 0n : 1n
                } catch {
                  return 1n
                }
              })
            return computed("result", () =>
              invariantExpect(total.get()).toEqual(5n),
            )
          },
        }),
      }),
    },
  }
  const signal = AbortSignal.timeout(3000)
  const source = await openStateSource(
    { provider: node.provider, expectedGenesisHash: node.base.hash },
    signal,
  )
  const repo = openStateRepository(":memory:", node.base.hash)
  const writer = new MonitorTransitions(
    repo,
    source,
    new InvariantRegistry([unstable, sum]),
    configuration(node),
  )
  const apply = () =>
    source.withBlock(source.getBestHead().hash, signal, async (pin) => {
      const commit = await writer.prepare({
        head: source.getBestObservation(),
        recovery: "head-gap",
        pin,
        check: () => pin.signal.throwIfAborted(),
      })
      if (!commit) throw new Error("Unexpected lagging head")
      commit()
    })
  try {
    await apply()
    node.announce(next)
    node.select(next)
    await waitForHead(source, "best", next.hash, signal)
    await apply()
    expect(repo.readCheckpoint().active?.best.block.hash).toBe(next.hash)
    expect(
      repo.outbox
        .pending(10)
        .map(({ frame }) => JSON.parse(new TextDecoder().decode(frame))),
    ).toMatchObject([
      {
        sequence: 1,
        checkId: "feedback",
        outcome: {
          kind: "execution-error",
          message: "Reactive settlement failed (nonconverging)",
        },
      },
      { sequence: 1, checkId: "sum", outcome: { details: { total: "1" } } },
      {
        sequence: 2,
        checkId: "feedback",
        outcome: { kind: "evaluated", status: "ok" },
      },
      { sequence: 2, checkId: "sum", outcome: { details: { total: "5" } } },
    ])
  } finally {
    writer.dispose()
    repo.close()
    source.close()
  }
})

test("head events drive pre-finality publication, sibling corrections and finality-only maintenance", async () => {
  const node = new RpcFixture()
  const left = node.block(2, node.base, { "0xaa0001": "0x01" })
  const right = node.block(3, node.base, { "0xaa0002": "0x09" })
  const stop = new AbortController()
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(3000)])
  const repo = openStateRepository(":memory:", node.base.hash)
  const source = await openStateSource(
    { provider: node.provider, expectedGenesisHash: node.base.hash },
    signal,
  )
  const frames: MonitorFrame[] = []
  let finalized = false
  const output = new MonitorOutput(repo.outbox, async (bytes) => {
    const frame: MonitorFrame = JSON.parse(new TextDecoder().decode(bytes))
    frames.push(frame)
    if (frame.kind !== "health" || frame.state.kind !== "ready") return
    const hash = frame.state.block.hash
    if (hash === node.base.hash) {
      node.announce(left)
      node.announce(right)
      node.select(left)
    } else if (hash === left.hash) node.select(right)
    else if (!finalized) {
      finalized = true
      node.finalize(right, [left])
    } else if (repo.readCheckpoint().active?.finalized.hash === right.hash)
      stop.abort()
  })
  try {
    try {
      await followSelectedHeads(source, new InvariantRegistry([sum]), {
        config: configuration(node),
        output,
        repo,
        signal,
      })
    } catch (error) {
      if (!stop.signal.aborted) throw error
    }
    expect(stop.signal.aborted).toBe(true)
    const durable = frames.filter(
      (frame) => frame.kind === "result" || frame.kind === "correction",
    )
    expect(durable.map((f) => [f.kind, f.block.hash])).toEqual([
      ["result", node.base.hash],
      ["result", left.hash],
      ["correction", right.hash],
      ["result", right.hash],
    ])
    expect(repo.readCheckpoint()).toMatchObject({
      sequence: 3,
      active: { finalized: { hash: right.hash } },
    })
    expect(repo.outbox.pending(10)).toHaveLength(4)
  } finally {
    stop.abort()
    source.close()
    repo.close()
  }
})

test.each(["intermediate", "target", "conflicting sibling"] as const)(
  "cold activation checks finality through commit for the %s block",
  async (boundary) => {
    const node = new RpcFixture()
    const middle = node.block(2, node.base)
    const tip = node.block(3, middle, { "0xaa0001": "0x05" })
    const nextFinal = boundary === "target" ? tip : middle
    const signal = AbortSignal.timeout(3000)
    const source = await openStateSource(
      { provider: node.provider, expectedGenesisHash: node.base.hash },
      signal,
    )
    const repo = openStateRepository(":memory:", node.base.hash)
    const worker = testWriter(repo, source, node)
    const abandon = spyOn(repo, "abandonGeneration")
    try {
      node.announce(middle)
      node.announce(tip)
      node.select(tip)
      await waitForHead(source, "best", tip.hash, signal)
      await source.withBlock(tip.hash, signal, async (pin) => {
        const commit = await prepareStartup(
          worker,
          source.getBestObservation(),
          {
            ...pin,
            async *snapshot(watch) {
              for await (const part of pin.snapshot(watch)) {
                if (part.kind === "complete") {
                  node.finalize(nextFinal)
                  await waitForHead(source, "finalized", nextFinal.hash, signal)
                }
                yield part
              }
            },
          },
        )
        if (boundary === "target") {
          const descendant = node.block(4, tip)
          node.announce(descendant)
          node.select(descendant)
          node.finalize(descendant)
          await waitForHead(source, "finalized", descendant.hash, signal)
        }
        if (boundary === "conflicting sibling") {
          const sibling = node.block(5, middle)
          node.announce(sibling)
          node.select(sibling)
          node.finalize(sibling, [tip])
          await waitForHead(source, "finalized", sibling.hash, signal)
          expect(commit).toThrowErrorMatchingSnapshot()
          expect(repo.readCheckpoint().active).toBeNull()
          return
        }
        const checkpoint = commit()
        try {
          expect(checkpoint.active?.best.block.hash).toBe(tip.hash)
          const anchor = checkpoint.active?.finalized
          const edge = repo.findRollback(tip.hash)
          if (boundary === "target") {
            expect(anchor?.hash).toBe(tip.hash)
            expect(edge).toBeUndefined()
          } else {
            expect(anchor?.hash).toBe(node.base.hash)
            expect(edge?.from.block.hash).toBe(anchor?.hash)
            expect(Array.from(edge?.undo ?? [])).toEqual([
              { childTrie: null, key: "0xaa0001", value: null },
            ])
          }
        } finally {
          worker.dispose()
        }
      })
      // Releasing the pin must not discard a successful activation or repeat a failed cleanup.
      expect(abandon).toHaveBeenCalledTimes(
        boundary === "conflicting sibling" ? 1 : 0,
      )
    } finally {
      abandon.mockRestore()
      source.close()
      repo.close()
    }
  },
)

test.each([true, false])(
  "cold startup verifies an ahead finalized head once (same branch: %s)",
  async (sameBranch) => {
    const node = new RpcFixture()
    const tip = node.block(2, node.base)
    const sibling = node.block(3, node.base)
    const middle = node.block(4, sameBranch ? tip : sibling)
    const latest = node.block(5, middle)
    const signal = AbortSignal.timeout(3000)
    const source = await openStateSource(
      { provider: node.provider, expectedGenesisHash: node.base.hash },
      signal,
    )
    const repo = openStateRepository(":memory:", node.base.hash)
    try {
      for (const block of [tip, sibling, middle, latest]) node.announce(block)
      node.select(tip)
      await waitForHead(source, "best", tip.hash, signal)
      const head = source.getBestObservation()
      await source.withBlock(tip.hash, signal, async (pin) => {
        node.select(latest)
        node.finalize(latest)
        await waitForHead(source, "finalized", latest.hash, signal)
        const headers = spyOn(source, "headerAt")
        const snapshot = spyOn(pin, "snapshot")
        const worker = testWriter(repo, source, node)
        const activation = prepareStartup(worker, head, pin)
        if (sameBranch) {
          const checkpoint = (await activation)()
          worker.dispose()
          expect(checkpoint.active?.finalized.hash).toBe(tip.hash)
        } else {
          await expect(activation).rejects.toMatchObject({ kind: "incomplete" })
          expect(snapshot).not.toHaveBeenCalled()
        }
        expect(headers.mock.calls.map(([hash]) => hash)).toEqual([middle.hash])
      })
    } finally {
      repo.close()
      source.close()
    }
  },
)

test("catch-up publishes each observed result and grants readiness only at the selected head", async () => {
  const node = new RpcFixture()
  const first = node.block(2, node.base)
  const latest = node.block(3, first)
  const stop = new AbortController()
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(3000)])
  const source = await openStateSource(
    { provider: node.provider, expectedGenesisHash: node.base.hash },
    signal,
  )
  const repo = openStateRepository(":memory:", node.base.hash)
  const results: string[] = []
  const ready: string[] = []
  let started = false
  const output = new MonitorOutput(repo.outbox, async (bytes) => {
    const frame: MonitorFrame = JSON.parse(new TextDecoder().decode(bytes))
    if (frame.kind === "evaluation" && frame.phase === "started" && !started) {
      started = true
      for (const block of [first, latest]) {
        node.announce(block)
        node.select(block)
      }
      await waitForHead(source, "best", latest.hash, signal)
      node.finalize(latest)
      await waitForHead(source, "finalized", latest.hash, signal)
    } else if (frame.kind === "result") {
      results.push(frame.block.hash)
    } else if (frame.kind === "health" && frame.state.kind === "ready") {
      ready.push(frame.state.block.hash)
      if (frame.state.block.hash === latest.hash) stop.abort()
    }
  })
  try {
    try {
      await followSelectedHeads(source, new InvariantRegistry([sum]), {
        config: configuration(node),
        repo,
        output,
        signal,
      })
    } catch (error) {
      if (!stop.signal.aborted) throw error
    }
    expect(results).toEqual([node.base.hash, first.hash, latest.hash])
    expect(ready).toEqual([latest.hash])
  } finally {
    stop.abort()
    repo.close()
    source.close()
  }
})
