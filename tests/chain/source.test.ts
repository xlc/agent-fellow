import { expect, test } from "bun:test"
import { Storage } from "@polkadot-api/substrate-bindings"
import {
  type ChainSourceOptions,
  openStateSource,
} from "../../src/chain/client.ts"
import { StorageCodecs } from "../../src/chain/codecs.ts"
import { eventDecoder } from "../../src/chain/events.ts"
import { bytes, fromHex, toHex } from "../../src/chain/rpc.ts"
import type { Hex, StateSource, WatchPlan } from "../../src/chain/source.ts"
import { RpcFixture } from "./rpc-fixture.ts"

const main = { childTrie: null, key: "0xaa01" } as const
const child = { childTrie: "0xab", key: "0xaa01" } as const
const noCoverage = { keys: [], mainTriePrefixes: [] }
const watch: WatchPlan = {
  keys: [
    main,
    child,
    { childTrie: null, key: "0xaa09" },
    { childTrie: null, key: "0x10" },
  ],
  mainTriePrefixes: ["0xaa", "0xaa00", "0xbb"],
  childTriePrefixes: [{ childTrie: "0xab", prefix: "0xaa" }],
}

function open(node: RpcFixture, overrides: Partial<ChainSourceOptions> = {}) {
  return openStateSource(
    {
      provider: node.provider,
      expectedGenesisHash: node.base.hash,
      pageSize: 1,
      ...overrides,
    },
    AbortSignal.timeout(3000),
  )
}

test("reads the same transfer indexes from a feed, pinned state and retained history using the parent runtime", async () => {
  const node = new RpcFixture()
  const metadata = new Uint8Array(
    await Bun.file(
      new URL("../../.papi/metadata/asset-hub.scale", import.meta.url),
    ).arrayBuffer(),
  )
  node.base.metadata = toHex(metadata)
  const { key } = eventDecoder(metadata)
  const record = `00020000000a02${"01".repeat(32)}${"02".repeat(32)}2a${"00".repeat(15)}00`
  const vector: Hex = `0x08${record}${record}`
  const block = node.block(2, node.base, { [key]: vector }, {}, 2)
  const feedBlock = node.block(3, node.base, {}, {}, 2)
  const cleared = node.block(4, node.base, { [key]: vector }, {}, 2)
  const source = await open(node)
  const signal = AbortSignal.timeout(3000)
  try {
    const retained = await source.nativeTransfers(block, signal)
    expect(
      retained.map(({ index, phase, amount }) => ({ index, phase, amount })),
    ).toEqual([
      { index: 0, phase: { type: "ApplyExtrinsic", value: 2 }, amount: "42" },
      { index: 1, phase: { type: "ApplyExtrinsic", value: 2 }, amount: "42" },
    ])
    node.announce(block)
    node.select(block)
    for await (const head of source.heads(signal)) {
      if (head.kind === "best" && head.block.hash === block.hash) break
    }
    expect(await source.nativeTransfers(block, signal)).toEqual(retained)
    const watch = { keys: [{ key, childTrie: null }], mainTriePrefixes: [] }
    node.writes(feedBlock, [[key, vector]])
    await source.writesAt(feedBlock.hash, watch, 50, signal)
    expect(await source.nativeTransfers(feedBlock, signal)).toEqual(retained)

    node.writes(cleared, [[key, null]])
    await source.writesAt(cleared.hash, watch, 50, signal)
    expect(await source.nativeTransfers(cleared, signal)).toEqual([])
  } finally {
    source.close()
  }
})

async function collect(
  source: StateSource,
  block: Hex,
  plan: WatchPlan,
  signal = AbortSignal.timeout(3000),
) {
  return source.withBlock(block, signal, async (pinned) => {
    const rows = new Map<string, Hex | null>()
    let complete = false
    for await (const result of pinned.snapshot(plan)) {
      if (result.kind === "complete") {
        expect(result.blockHash).toBe(block)
        expect(complete).toBe(false)
        expect(result.covered.keys).toHaveLength(plan.keys.length)
        expect(result.covered.keys).toEqual(expect.arrayContaining(plan.keys))
        expect(result.covered.mainTriePrefixes).toEqual(plan.mainTriePrefixes)
        expect(result.covered.childTriePrefixes).toEqual(
          plan.childTriePrefixes ?? [],
        )
        complete = true
      } else {
        for (const { key, childTrie, value } of result.rows) {
          const id = `${childTrie ?? "main"}:${key}`
          expect(rows.has(id)).toBe(false)
          rows.set(id, value === null ? null : toHex(value))
        }
      }
    }
    expect(complete).toBe(true)
    return Object.fromEntries(rows)
  })
}

test("reports independent ordered heads and ties wildcard coverage to the requested block and scope", async () => {
  const node = new RpcFixture()
  const source = await open(node)
  try {
    const heads = source
      .heads(AbortSignal.timeout(3000))
      [Symbol.asyncIterator]()
    expect((await heads.next()).value).toMatchObject({
      kind: "finalized",
      block: { hash: node.base.hash },
    })
    expect((await heads.next()).value).toMatchObject({
      kind: "best",
      block: { hash: node.base.hash },
    })
    const left = node.block(2, node.base)
    const right = node.block(3, node.base)
    const delayed = Promise.withResolvers<void>()
    node.pausedHeaders.set(left.hash, delayed.promise)
    node.writes(left, [
      ["0xAA01", "0x"],
      ["0xaa01", "0x"],
      ["0xaa05", null],
    ])
    node.announce(left)
    node.announce(right)
    node.select(left)
    node.select(right)
    await Bun.sleep(0)
    expect(source.getBestHead().hash).toBe(node.base.hash)
    const beforeRelease = Date.now()
    await Bun.sleep(10)
    delayed.resolve()
    const leftEvent = (await heads.next()).value
    const rightEvent = (await heads.next()).value
    expect(leftEvent).toMatchObject({
      kind: "best",
      block: { hash: left.hash },
    })
    expect(rightEvent).toMatchObject({
      kind: "best",
      block: { hash: right.hash },
    })
    if (rightEvent?.kind !== "best") throw new Error("Missing best event")
    expect(rightEvent.observedAt).toBeLessThanOrEqual(beforeRelease)
    expect(source.getBestObservation()).toEqual(rightEvent)
    const replay = source
      .heads(AbortSignal.timeout(1000))
      [Symbol.asyncIterator]()
    await replay.next()
    expect((await replay.next()).value).toEqual(rightEvent)
    await replay.return?.()
    expect(source.getFinalizedHead().hash).toBe(node.base.hash)

    const partial = await source.writesAt(
      left.hash,
      watch,
      0,
      AbortSignal.timeout(1000),
    )
    expect(partial.covered.keys).toMatchSnapshot("certified exact keys")
    expect(partial.covered.childTriePrefixes ?? []).toEqual([])
    expect(partial.changes).toEqual([
      { ...main, value: fromHex("0x") },
      { childTrie: null, key: "0xaa05", value: null },
    ])
    const late = source.writesAt(
      right.hash,
      { keys: [main], mainTriePrefixes: [] },
      1000,
      AbortSignal.timeout(1500),
    )
    node.writes(right, [["0xff", "0x01"]])
    expect(await late).toMatchObject({
      blockHash: right.hash,
      covered: { keys: [main], mainTriePrefixes: [] },
      changes: [],
    })
    node.finalize(right, [left])
    expect((await heads.next()).value).toMatchObject({
      kind: "finalized",
      block: { hash: right.hash },
    })
    expect(source.getBestHead().hash).toBe(right.hash)
    node.writes(left, [[main.key, "0x03"]])
    expect(
      (await source.writesAt(left.hash, watch, 0, AbortSignal.timeout(1000)))
        .changes,
    ).toEqual([])
    await heads.return?.()
  } finally {
    source.close()
  }
})

test.each([0, ""])(
  "storage subscription ID %j receives writes and is used to unsubscribe",
  async (id) => {
    const node = new RpcFixture()
    node.storageSubscriptionId = id
    const source = await open(node)
    try {
      node.writes(node.base, [[main.key, "0x01"]])
      const plan = { keys: [main], mainTriePrefixes: [] }
      expect(
        await source.writesAt(
          node.base.hash,
          plan,
          0,
          AbortSignal.timeout(1000),
        ),
      ).toMatchObject({
        covered: plan,
        changes: [{ ...main, value: fromHex("0x01") }],
      })
    } finally {
      source.close()
    }
    expect(
      node.requests.find(({ method }) => method === "state_unsubscribeStorage")
        ?.params,
    ).toEqual([id])
  },
)

test("never certifies a missing notification, an invalid batch, or an evicted batch", async () => {
  const node = new RpcFixture()
  const source = await open(node, { maxBufferedBlocks: 2 })
  const mainWatch = { keys: [main], mainTriePrefixes: [] }
  const signal = AbortSignal.timeout(3000)
  const next = node.block(2, node.base)
  const last = node.block(3, next)
  try {
    expect(
      (await source.writesAt(node.base.hash, mainWatch, 2, signal)).covered,
    ).toEqual(noCoverage)
    node.writes(node.base, [
      [main.key, "0x01"],
      [main.key, "0x02"],
    ])
    expect(
      (await source.writesAt(node.base.hash, mainWatch, 0, signal)).covered,
    ).toEqual(noCoverage)
    const heads = source.heads(signal)[Symbol.asyncIterator]()
    await heads.next()
    await heads.next()
    node.writes(next, [[main.key, "0x01"]])
    node.writes(last, [[main.key, "0x03"]])
    node.announce(next)
    node.announce(last)
    node.select(last)
    expect((await heads.next()).value).toMatchObject({
      kind: "best",
      block: { hash: last.hash },
    })
    expect(
      (await source.writesAt(node.base.hash, mainWatch, 0, signal)).covered,
    ).toEqual(noCoverage)
    expect(
      (await source.writesAt(last.hash, mainWatch, 0, signal)).covered,
    ).toEqual(mainWatch)
    node.rawWrites({ block: last.hash, changes: [[main.key, "0xz"]] })
    expect((await heads.next()).value).toMatchObject({ kind: "storage-gap" })
    await heads.return?.()
    expect(
      (await source.writesAt(last.hash, mainWatch, 0, signal)).covered,
    ).toEqual(noCoverage)
    node.writes(last, [[main.key, "0x03"]])
    expect(
      (await source.writesAt(last.hash, mainWatch, 0, signal)).covered,
    ).toEqual(noCoverage)
    node.follow({ event: "stop" })
    node.writes(last, [[main.key, "0x03"]])
    await expect(
      source.writesAt(last.hash, mainWatch, 0, signal),
    ).rejects.toMatchObject({ kind: "session-lost" })
  } finally {
    source.close()
  }
})

test("snapshots page both tries at the target, preserve absences, and reflect complete range deletions", async () => {
  const node = new RpcFixture()
  const left = node.block(
    2,
    node.base,
    { "0xaa": "0x", "0xaa00": "0xff", "0xaa01": "0xf0", "0x10": "0xee" },
    { "0xaa01": "0x01" },
  )
  const right = node.block(3, node.base, { "0xaa01": "0x02", "0xbbff": "0xf1" })
  node.best = left
  const source = await open(node, { probeWatch: () => watch })
  try {
    expect(await collect(source, left.hash, watch)).toEqual({
      "main:0x10": "0xee",
      "main:0xaa": "0x",
      "main:0xaa00": "0xff",
      "main:0xaa01": "0xf0",
      "main:0xaa09": null,
      "0xab:0xaa01": "0x01",
    })
    node.announce(right)
    node.select(right)
    expect(
      (await source.writesAt(right.hash, watch, 0, AbortSignal.timeout(1000)))
        .covered,
    ).toEqual(noCoverage)
    expect(await collect(source, right.hash, watch)).toEqual({
      "main:0x10": null,
      "main:0xaa01": "0x02",
      "main:0xaa09": null,
      "main:0xbbff": "0xf1",
      "0xab:0xaa01": null,
    })
    node.brokenPageAt = "0xaa"
    await source.withBlock(
      left.hash,
      AbortSignal.timeout(1000),
      async (pinned) => {
        const pages = pinned
          .snapshot({ keys: [], mainTriePrefixes: ["0xaa"] })
          [Symbol.asyncIterator]()
        expect((await pages.next()).value).toMatchObject({
          kind: "rows",
          rows: [{ key: "0xaa" }],
        })
        await expect(pages.next()).rejects.toMatchObject({ kind: "incomplete" })
      },
    )
  } finally {
    source.close()
  }
})

test("retries discarded exact items and unpins a retired block only after cancellation", async () => {
  const node = new RpcFixture()
  const left = node.block(2, node.base, { "0x12": "0x", "0x13": "0x01" })
  const right = node.block(3, node.base)
  node.best = left
  const source = await open(node)
  try {
    const exact: WatchPlan = {
      keys: [
        { childTrie: null, key: "0x12" },
        { childTrie: null, key: "0x13" },
        { childTrie: null, key: "0x14" },
      ],
      mainTriePrefixes: [],
    }
    node.discard = 1
    expect(await collect(source, left.hash, exact)).toEqual({
      "main:0x12": "0x",
      "main:0x13": "0x01",
      "main:0x14": null,
    })
    node.pauseStorage = true
    node.storageStarted = Promise.withResolvers<void>()
    const controller = new AbortController()
    const reading = collect(source, left.hash, exact, controller.signal)
    void reading.catch(() => undefined)
    await node.storageStarted.promise
    node.announce(right)
    node.select(right)
    node.finalize(right, [left])
    expect(
      node.requests.some(
        (req) =>
          req.method === "chainHead_v1_unpin" &&
          JSON.stringify(req.params).includes(left.hash),
      ),
    ).toBe(false)
    controller.abort()
    await expect(reading).rejects.toMatchObject({ kind: "cancelled" })
    expect(
      node.requests.some((req) => req.method === "chainHead_v1_stopOperation"),
    ).toBe(true)
    expect(
      node.requests.some(
        (req) =>
          req.method === "chainHead_v1_unpin" &&
          JSON.stringify(req.params).includes(left.hash),
      ),
    ).toBe(true)
    node.hiddenBlocks.add(left.hash)
    await expect(
      source.headerAt(left.hash, AbortSignal.timeout(1000)),
    ).rejects.toMatchObject({ kind: "unavailable" })
  } finally {
    source.close()
  }
  expect(
    node.requests.some((req) => req.method === "state_unsubscribeStorage"),
  ).toBe(true)
  expect(
    node.requests.some((req) => req.method === "chainHead_v1_unfollow"),
  ).toBe(true)
  expect(node.connections.size).toBe(0)
})

test("session loss interrupts unresolved reads and invalidates their feed coverage", async () => {
  const node = new RpcFixture()
  const source = await open(node)
  const plan = { keys: [main], mainTriePrefixes: [] }
  const signal = AbortSignal.timeout(3000)
  try {
    node.pauseStorage = true
    node.storageStarted = Promise.withResolvers<void>()
    const pending = collect(source, node.base.hash, plan, signal)
    void pending.catch(() => undefined)
    await node.storageStarted.promise
    node.follow({ event: "stop" })
    node.writes(node.base, [[main.key, "0x42"]])
    await expect(pending).rejects.toMatchObject({ kind: "session-lost" })
    await expect(
      source.writesAt(node.base.hash, plan, 0, signal),
    ).rejects.toMatchObject({ kind: "session-lost" })
  } finally {
    source.close()
  }
  node.pauseStorage = false
  const replacement = await open(node)
  try {
    expect(
      (await replacement.writesAt(node.base.hash, plan, 0, signal)).covered,
    ).toEqual(noCoverage)
    expect(await collect(replacement, node.base.hash, plan, signal)).toEqual({
      "main:0xaa01": null,
    })
  } finally {
    replacement.close()
  }
})

test("distinguishes installed and execution runtime and selects metadata-specific encoders", async () => {
  const node = new RpcFixture()
  const next = node.block(2, node.base, {}, {}, 2)
  node.best = next
  const source = await open(node)
  try {
    await source.withBlock(
      next.hash,
      AbortSignal.timeout(1000),
      async (pinned) => {
        const installed = await pinned.runtime()
        const executed = await pinned.executionRuntime()
        expect(installed.blockHash).toBe(next.hash)
        expect(installed.specVersion).toBe(2)
        installed.metadata[0] = 0
        const fresh = await pinned.runtime()
        expect(fresh.metadata[0]).toBe(0x6d)
        expect(executed?.blockHash).toBe(node.base.hash)
        expect(executed?.specVersion).toBe(1)
        if (!executed) throw new Error("Missing execution runtime")
        const codecs = new StorageCodecs()
        const current = codecs.get(fresh, "Fixture", "Items")
        const old = codecs.get(executed, "Fixture", "Items")
        expect(current.prefix()).toBe(
          bytes(Storage("ActualPrefix")("Items").enc()),
        )
        expect(current.decodeKey(current.key(4))).toEqual([4])
        expect(current.decode(fromHex("0x01000000"))).toBe(1)
        expect(old.decode(fromHex("0x0100"))).toBe(1)
        expect(() => old.decode(fromHex("0x01000000"))).toThrow()
        const opaque = codecs.get(fresh, "Fixture", "Opaque")
        expect(opaque.decodeKey(opaque.key(4))).toBeNull()
        expect(() =>
          codecs.get(installed, "Missing", "Items"),
        ).toThrowErrorMatchingSnapshot()
        // A profile that needs a reversible key cannot use Opaque, but raw replication can.
        const rawKey = opaque.key(4)
        const populated = node.block(3, next, { [rawKey]: "0x09000000" }, {}, 2)
        node.announce(populated)
        node.select(populated)
        expect(
          await collect(source, populated.hash, {
            keys: [{ childTrie: null, key: rawKey }],
            mainTriePrefixes: [opaque.prefix()],
          }),
        ).toEqual({ [`main:${rawKey}`]: "0x09000000" })
      },
    )
  } finally {
    source.close()
  }
})

test("rejects the wrong genesis and a missing mandatory RPC before reporting readiness", async () => {
  const node = new RpcFixture()
  const sibling = node.block(2, node.base)
  await expect(
    open(node, { expectedGenesisHash: sibling.hash }),
  ).rejects.toMatchObject({ kind: "genesis-mismatch" })
  expect(
    node.requests.some((req) => req.method === "chainHead_v1_follow"),
  ).toBe(false)
  node.unsupportedMethod = "chainHead_v1_follow"
  await expect(open(node)).rejects.toMatchObject({ kind: "unsupported" })
  node.unsupportedMethod = "state_getKeysPaged"
  await expect(open(node)).rejects.toMatchObject({ kind: "unsupported" })
  expect(node.connections.size).toBe(0)
  expect(bytes(`0x${"00".repeat(3_000_000)}`).length).toBe(6_000_002)
})

test("keeps the published best and finalized heads readable until replacements are resolved", async () => {
  const node = new RpcFixture()
  const left = node.block(2, node.base)
  const right = node.block(3, node.base)
  node.best = left
  const source = await open(node)
  const signal = AbortSignal.timeout(3000)
  try {
    const heads = source.heads(signal)[Symbol.asyncIterator]()
    await heads.next()
    await heads.next()
    const delayed = Promise.withResolvers<void>()
    node.pausedHeaders.set(right.hash, delayed.promise)
    node.announce(right)
    node.select(right)
    node.finalize(right, [left])
    expect(source.getBestHead().hash).toBe(left.hash)
    expect(source.getFinalizedHead().hash).toBe(node.base.hash)
    await source.withBlock(left.hash, signal, async (block) =>
      expect(block.block.hash).toBe(left.hash),
    )
    await source.withBlock(node.base.hash, signal, async (block) =>
      expect(block.block.hash).toBe(node.base.hash),
    )
    const unpinned = (block: Hex) =>
      node.requests.some(
        ({ method, params }) =>
          method === "chainHead_v1_unpin" &&
          JSON.stringify(params).includes(block),
      )
    expect(unpinned(left.hash)).toBe(false)
    expect(unpinned(node.base.hash)).toBe(false)
    delayed.resolve()
    expect((await heads.next()).value).toMatchObject({
      kind: "best",
      block: { hash: right.hash },
    })
    expect((await heads.next()).value).toMatchObject({
      kind: "finalized",
      block: { hash: right.hash },
    })
    expect(unpinned(left.hash)).toBe(true)
    expect(unpinned(node.base.hash)).toBe(true)
    await heads.return?.()
  } finally {
    source.close()
  }
})

test("a selected head's header deadline stays visible when the session closes", async () => {
  const node = new RpcFixture()
  const next = node.block(2, node.base)
  const source = await open(node, { requestTimeoutMs: 50 })
  const heads = source.heads(AbortSignal.timeout(1000))[Symbol.asyncIterator]()
  const delayed = Promise.withResolvers<void>()
  try {
    await heads.next()
    await heads.next()
    node.pausedHeaders.set(next.hash, delayed.promise)
    node.announce(next)
    node.select(next)
    await expect(heads.next()).rejects.toMatchObject({ kind: "deadline" })
    expect(node.connections.size).toBe(0)
  } finally {
    delayed.resolve()
    source.close()
  }
})

test("requires pinned coverage for child roots and ranges that contain them", async () => {
  const node = new RpcFixture()
  const root = "0x3a6368696c645f73746f726167653a64656661756c743aab"
  const block = node.block(2, node.base, { [root]: "0x01", [main.key]: "0x20" })
  node.best = block
  const source = await open(node, { pageSize: 1024 })
  const signal = AbortSignal.timeout(3000)
  try {
    const declarations: WatchPlan = {
      keys: [main, { childTrie: null, key: root }],
      mainTriePrefixes: ["0x3a63", "0xaa"],
    }
    node.writes(block, [[main.key, "0x20"]])
    const writes = await source.writesAt(block.hash, declarations, 0, signal)
    expect(writes.covered).toEqual({ keys: [main], mainTriePrefixes: ["0xaa"] })
    expect(await collect(source, block.hash, declarations)).toEqual({
      [`main:${root}`]: "0x01",
      [`main:${main.key}`]: "0x20",
    })
    expect(
      node.requests.some(
        ({ method, params }) =>
          method === "state_getKeysPaged" && params?.[1] === 1000,
      ),
    ).toBe(true)
  } finally {
    source.close()
  }
})

test("a slow head subscriber resumes on the live session at its latest best and finality", async () => {
  const node = new RpcFixture()
  const source = await open(node, { maxPinnedBlocks: 4 })
  const signal = AbortSignal.timeout(3000)
  const slow = source.heads(signal)[Symbol.asyncIterator]()
  const fast = source.heads(signal)[Symbol.asyncIterator]()
  try {
    await slow.next()
    await fast.next()
    await fast.next()
    const left = node.block(2, node.base),
      right = node.block(3, node.base)
    node.announce(left)
    node.announce(right)
    for (const block of [left, right, left, right, left, right]) {
      node.select(block)
      expect((await fast.next()).value).toMatchObject({
        kind: "best",
        block: { hash: block.hash },
      })
    }
    node.finalize(right, [left])
    await fast.next()
    expect((await slow.next()).value).toMatchObject({
      kind: "head-gap",
      best: source.getBestObservation(),
      finalized: source.getFinalizedHead(),
    })
    const next = node.block(4, right)
    node.announce(next)
    node.select(next)
    expect((await slow.next()).value).toMatchObject({
      kind: "best",
      block: { hash: next.hash },
    })
  } finally {
    await fast.return?.()
    await slow.return?.()
    source.close()
  }
})

test("snapshot value pages use the configured concurrency and preserve pinned key order", async () => {
  const keys: Hex[] = ["0xaa01", "0xaa02", "0xaa03", "0xaa04", "0xaa05"]
  let active = 0
  let peak = 0
  const node = new RpcFixture({
    async page(_block, _trie, prefix, cursor, size) {
      return keys
        .filter((k) => k.startsWith(prefix) && (cursor === null || k > cursor))
        .slice(0, size)
    },
    async values(_block, _trie, requested) {
      active++
      peak = Math.max(peak, active)
      try {
        await Bun.sleep(requested[0] === keys[0] ? 6 : 1)
        return requested.map((key) => (keys.includes(key) ? "0x01" : null))
      } finally {
        active--
      }
    },
  })
  const source = await open(node, { fetchConcurrency: 2 })
  try {
    const rows = await collect(source, node.base.hash, {
      keys: [],
      mainTriePrefixes: ["0xaa"],
    })
    expect(Object.keys(rows)).toEqual(keys.map((key) => `main:${key}`))
    expect(peak).toBe(2)
  } finally {
    source.close()
  }
})

test("split pages publish ordered pinned rows only after every part succeeds", async () => {
  const first = main.key
  const second = "0xaa02"
  const values = {
    [first]: "0x01",
    [second]: "0x02",
    "0xaa03": "0x03",
  } as const
  const childValues = { [first]: "0x11", [second]: "0x12" } as const
  const tries = new Map<Hex | null, Record<string, Hex>>([
    [null, values],
    [child.childTrie, childValues],
  ])
  const plan: WatchPlan = {
    keys: [],
    mainTriePrefixes: ["0xaa"],
    childTriePrefixes: [{ childTrie: child.childTrie, prefix: "0xaa" }],
  }
  let omitSecond = false
  let cancelSecond: AbortController | undefined
  const node = new RpcFixture({
    async page(_block, trie, prefix, cursor, size) {
      return (Object.keys(tries.get(trie) ?? {}) as Hex[])
        .filter(
          (key) => key.startsWith(prefix) && (cursor === null || key > cursor),
        )
        .slice(0, size)
    },
    async values(_block, trie, requested) {
      return requested.map((key) => {
        if (trie === null && key === second) {
          cancelSecond?.abort()
          if (omitSecond) return null
        }
        return tries.get(trie)?.[key] ?? null
      })
    },
  })
  const source = await open(node, { pageSize: 5 })
  const block = node.base.hash
  try {
    for (const mode of ["oversized", "missing", "cancelled"] as const) {
      const stop = new AbortController()
      const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(3000)])
      node.maximumValueKeys = mode === "oversized" ? 0 : 1
      omitSecond = mode === "missing"
      cancelSecond = mode === "cancelled" ? stop : undefined
      const events: string[] = []
      const snapshot = source.withBlock(block, signal, async (pin) => {
        for await (const event of pin.snapshot(plan)) events.push(event.kind)
      })
      await expect(snapshot).rejects.toMatchObject({
        kind: mode === "cancelled" ? mode : "incomplete",
      })
      expect(events).toEqual([])
    }
    cancelSecond = undefined
    const rows = await collect(source, block, plan)
    expect(Object.entries(rows)).toEqual(
      [...tries].flatMap(([trie, entries]) =>
        Object.entries(entries).map(([key, value]): [string, Hex] => [
          `${trie ?? "main"}:${key}`,
          value,
        ]),
      ),
    )
  } finally {
    source.close()
  }
})
