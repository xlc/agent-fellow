import { expect, spyOn, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AccountId, Blake2256 } from "@polkadot-api/substrate-bindings"
import { getTypedCodecs } from "polkadot-api"
import { assetHub } from "../../.papi/descriptors/dist/index.js"
import { openStateSource } from "../../src/chain/client.ts"
import { StorageCodecs } from "../../src/chain/codecs.ts"
import { fromHex, toHex } from "../../src/chain/rpc.ts"
import type { Hex, StateSource, StorageChange } from "../../src/chain/source.ts"
import { monitorConfig, validateConfig } from "../../src/config.ts"
import type { MonitorFrame } from "../../src/core/protocol.ts"
import { openStateRepository } from "../../src/db/state-repository.ts"
import type { LoadedInvariant } from "../../src/invariants/definition.ts"
import {
  MonitorTransitions,
  prepareGeneration,
} from "../../src/monitor/checkpoint.ts"
import type { HeadRun } from "../../src/monitor/head-buffer.ts"
import { defineStorageInvariant, storageSum } from "../../src/monitor/index.ts"
import { followSelectedHeads } from "../../src/monitor/main.ts"
import { MonitorOutput } from "../../src/monitor/output.ts"
import { StateStore } from "../../src/monitor/state-store.ts"
import { assetHubStorage } from "../../src/runtime/asset-hub-storage.ts"
import { InvariantRegistry } from "../../src/runtime/registry.ts"
import { type FixtureBlock, RpcFixture } from "../chain/rpc-fixture.ts"
import { accounts, row } from "../reactive/fixture.ts"

const empty = { keys: [], mainTriePrefixes: [] }
const sum: LoadedInvariant = {
  reference: { id: "sum", module: "/fixture", category: "general" },
  definition: {
    id: "sum",
    revision: "1",
    declare: () => ({
      controls: empty,
      data: { keys: [], mainTriePrefixes: ["0xaa"] },
      select: () => ({
        kind: "run",
        key: "stable",
        observation: "sample",
        build({ storage, computed }) {
          const total = storage.map(accounts).sum("sum", BigInt)
          return computed("result", () => ({
            kind: "evaluated",
            status: "ok",
            message: String(total.get()),
          }))
        },
      }),
    }),
  },
}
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
          monitor: { invariants: [sum.reference] },
        },
      ],
    },
    ".",
  )
  const [chain] = cfg.chains
  if (!chain) throw new Error("Missing test configuration")
  return monitorConfig(cfg, chain)
}

test("a generated account sum follows a replacement best head after reopening SQLite", async () => {
  const node = new RpcFixture()
  const rawMetadata = await assetHub.getMetadata()
  const keys = new StorageCodecs().get(
    { metadata: rawMetadata, metadataHash: toHex(Blake2256(rawMetadata)) },
    "System",
    "Account",
  )
  const codec = (await getTypedCodecs(assetHub)).query.System.Account.value
  const key = (i: number) =>
    keys.key(AccountId().dec(new Uint8Array(32).fill(i)))
  const balance = (free: bigint) =>
    toHex(
      codec.enc({
        nonce: 0,
        consumers: 1,
        providers: 1,
        sufficients: 0,
        data: { free, reserved: 1n, frozen: 0n, flags: 0n },
      }),
    )
  node.base.tries.get(null)?.set(key(1), balance(2n))
  const left = node.block(2, node.base, {
    [key(1)]: balance(8n),
    [key(2)]: balance(5n),
  })
  const right = node.block(3, node.base, { [key(2)]: balance(3n) })
  for (const block of [node.base, left, right])
    block.metadata = toHex(rawMetadata)
  const definition = defineStorageInvariant(
    {
      id: "account-sum",
      storage: {
        total: storageSum(
          assetHubStorage("System", "Account"),
          ({ data }) => data.free + data.reserved,
        ),
      },
    },
    ({ total }) => ({ status: "ok", message: String(total) }),
  )
  const registry = new InvariantRegistry([
    {
      definition,
      reference: { id: definition.id, module: "/fixture", category: "general" },
    },
  ])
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
      expect(commit().active?.best.block.hash).toBe(block.hash)
    })
    const rows = block.tries.get(null)
    if (!rows) throw new Error("Missing fixture state")
    const fullTotal = [...rows.values()].reduce((total, value) => {
      const { data } = codec.dec(fromHex(value))
      return total + data.free + data.reserved
    }, 0n)
    const result = repo.outbox
      .pending(20)
      .map(({ frame }) => JSON.parse(new TextDecoder().decode(frame)))
      .find(
        (frame) => frame.kind === "result" && frame.block.hash === block.hash,
      )
    expect(result?.outcome).toMatchObject({
      kind: "evaluated",
      message: String(fullTotal),
    })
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
    expect(
      [...repo.iterateState(active.generation)].map(({ key }) => key),
    ).toEqual([key(2)])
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
    const prepare = async (abandon: boolean) =>
      source.withBlock(head.block.hash, signal, async (pin) => {
        const activate = await prepareGeneration(
          repo,
          source,
          {
            head,
            recovery: "startup",
            pin,
            check: () => pin.signal.throwIfAborted(),
          },
          new InvariantRegistry([sum]),
          1,
        )
        expect(repo.readCheckpoint().active).toBe(null)
        if (abandon) return
        const { checkpoint, runner } = activate()
        runner.dispose()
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
        outcome: { message: "13" },
      },
    ])
    const worker = new MonitorTransitions(
      repo,
      source,
      new InvariantRegistry([sum]),
      configuration(f),
    )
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
          commit()
        })
        break
      }
      const before = repo.readCheckpoint()
      const outbox = repo.outbox.pending(10)
      f.finalize(mid)
      await waitForHead(source, "finalized", mid.hash, signal)
      const final = source.getFinalizedHead()
      expect(await worker.advanceFinality(final, signal)).toBe(true)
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
      expect(await worker.advanceFinality(active.finalized, signal)).toBe(true)
      await expect(
        worker.advanceFinality({ ...final, hash: tip.hash }, signal),
      ).rejects.toThrow("Conflicting")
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
  const tip = node.block(2, node.base)
  const signal = AbortSignal.timeout(3000)
  const source = await openStateSource(
    { provider: node.provider, expectedGenesisHash: node.base.hash },
    signal,
  )
  const repo = openStateRepository(":memory:", node.base.hash)
  async function activate(check: LoadedInvariant) {
    const head = source.getBestObservation()
    await source.withBlock(head.block.hash, signal, async (pin) => {
      const commit = await prepareGeneration(
        repo,
        source,
        {
          head,
          pin,
          recovery: "startup",
          check: () => pin.signal.throwIfAborted(),
        },
        new InvariantRegistry([check]),
        2,
      )
      commit().runner.dispose()
    })
  }
  try {
    await activate(sum)
    const sample = repo.readObservations()
    expect(sample).toEqual([{ id: "sum", observation: { state: "sample" } }])
    node.announce(tip)
    node.select(tip)
    await waitForHead(source, "best", tip.hash, signal)
    await activate({
      ...sum,
      definition: {
        ...sum.definition,
        declare: () => ({
          kind: "unsupported",
          reason: "Unavailable control layout",
        }),
      },
    })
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
        await expect(go(right, "branch-change")).rejects.toThrow(
          "injected commit failure",
        )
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
      expect(frames.slice(4).map((f) => f.outcome.message)).toEqual(["12", "7"])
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
    try {
      node.announce(middle)
      node.announce(tip)
      node.select(tip)
      await waitForHead(source, "best", tip.hash, signal)
      await source.withBlock(tip.hash, signal, async (pin) => {
        const commit = await prepareGeneration(
          repo,
          source,
          {
            head: source.getBestObservation(),
            recovery: "startup",
            check: () => pin.signal.throwIfAborted(),
            pin: {
              ...pin,
              async *snapshot(watch) {
                for await (const part of pin.snapshot(watch)) {
                  if (part.kind === "complete") {
                    node.finalize(nextFinal)
                    await waitForHead(
                      source,
                      "finalized",
                      nextFinal.hash,
                      signal,
                    )
                  }
                  yield part
                }
              },
            },
          },
          new InvariantRegistry([sum]),
          1,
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
          expect(commit).toThrow("Finality changed")
          expect(repo.readCheckpoint().active).toBeNull()
          return
        }
        const { checkpoint, runner } = commit()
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
          runner.dispose()
        }
      })
    } finally {
      source.close()
      repo.close()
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
