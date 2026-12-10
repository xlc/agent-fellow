import { expect, test } from "bun:test"
import { openStateSource } from "../../src/chain/client.ts"
import type { StateSource } from "../../src/chain/source.ts"
import { BestHeadBuffer, type HeadRun } from "../../src/monitor/head-buffer.ts"
import { TargetAncestry } from "../../src/monitor/synchronizer.ts"
import { RpcFixture } from "../chain/rpc-fixture.ts"

test("checks a pinned branch against its tip and parent without RPC and reuses historical headers", async () => {
  const f = new RpcFixture()
  const one = f.block(2, f.base)
  const two = f.block(3, one)
  const tip = f.block(4, two)
  const other = f.block(5, one)
  const reads: string[] = []
  const signal = new AbortController()
  const branch = new TargetAncestry(
    tip,
    {
      async headerAt(hash) {
        reads.push(hash)
        const header = f.blocks.get(hash)
        if (!header) throw new Error("Unexpected header")
        return header
      },
    },
    signal.signal,
  )
  expect(await branch.contains(tip)).toBe(true)
  expect(await branch.contains(two)).toBe(true)
  expect(await branch.contains(other)).toBe(false)
  expect(await branch.contains(f.block(6, tip))).toBe(false)
  expect(reads).toEqual([])
  expect(await branch.contains(f.base)).toBe(true)
  expect(await branch.contains(one)).toBe(true)
  expect(reads).toEqual([two.hash, one.hash])
  signal.abort()
  await expect(branch.contains(tip)).rejects.toMatchObject({
    kind: "cancelled",
  })
})
test("ancestry stays unknown if an intermediate header is missing or disconnected", async () => {
  const f = new RpcFixture()
  const one = f.block(2, f.base)
  const two = f.block(3, one)
  for (const wrong of [f.base, { ...one, number: 0 }]) {
    const branch = new TargetAncestry(
      two,
      { headerAt: async () => wrong },
      AbortSignal.timeout(1000),
    )
    await expect(branch.contains(f.base)).rejects.toMatchObject({
      kind: "incomplete",
    })
  }
  const missing = new TargetAncestry(
    two,
    {
      headerAt: async () => {
        throw new Error("Missing historical header")
      },
    },
    AbortSignal.timeout(1000),
  )
  await expect(missing.contains(f.base)).rejects.toThrow(
    "Missing historical header",
  )
})

function pins(f: RpcFixture): Pick<StateSource, "withBlock" | "retainBlock"> {
  return {
    retainBlock: () => () => {},
    async withBlock(hash, signal, work) {
      const block = f.blocks.get(hash)
      if (!block) throw new Error("Unknown fixture block")
      const lease = new AbortController()
      try {
        return await work({
          block,
          signal: AbortSignal.any([signal, lease.signal]),
          snapshot() {
            throw new Error("Unexpected snapshot")
          },
          runtime() {
            throw new Error("Unexpected runtime read")
          },
          executionRuntime: async () => null,
        })
      } finally {
        lease.abort()
      }
    },
  }
}

test("a slow transition commits retained descendants in order with their original times", async () => {
  const f = new RpcFixture()
  const one = f.block(2, f.base)
  const two = f.block(3, one)
  const buffer = new BestHeadBuffer(pins(f), {
    maxBufferedHeads: 2,
    evaluationTimeoutMs: 1000,
  })
  const signal = AbortSignal.timeout(2000)
  const committed: [string, number][] = []
  const hold = Promise.withResolvers<void>()
  const prepare = async (run: HeadRun): Promise<() => undefined> => {
    if (run.head.block === f.base) await hold.promise
    return () => {
      committed.push([run.head.block.hash, run.head.observedAt])
    }
  }
  expect(buffer.observe({ kind: "best", block: f.base, observedAt: 10 })).toBe(
    "startup",
  )
  const slow = buffer.runNext(signal, prepare)
  buffer.observe({ kind: "best", block: one, observedAt: 11 })
  buffer.observe({ kind: "best", block: one, observedAt: 90 })
  buffer.observe({ kind: "best", block: two, observedAt: 12 })
  hold.resolve()
  await slow
  while (await buffer.runNext(signal, prepare)) {}
  expect(committed).toEqual([
    [f.base.hash, 10],
    [one.hash, 11],
    [two.hash, 12],
  ])
})
test.each(["overflow", "branch-change", "storage-gap"] as const)(
  "%s cancels unfinished reads and discards old work",
  async (reason) => {
    const f = new RpcFixture()
    const one = f.block(2, f.base)
    const two = f.block(3, reason === "branch-change" ? f.base : one)
    const buffer = new BestHeadBuffer(pins(f), {
      maxBufferedHeads: 1,
      evaluationTimeoutMs: 1000,
    })
    const signal = AbortSignal.timeout(2000)
    buffer.observe({ kind: "best", block: f.base, observedAt: 1 })
    let commits = 0
    const interrupted = buffer.runNext(signal, async (run) => {
      await new Promise((done) =>
        run.pin.signal.addEventListener("abort", done, { once: true }),
      )
      return () => {
        commits++
      }
    })
    buffer.observe({ kind: "best", block: one, observedAt: 2 })
    if (reason === "storage-gap") buffer.observe({ kind: reason })
    else
      expect(buffer.observe({ kind: "best", block: two, observedAt: 3 })).toBe(
        reason,
      )
    await interrupted
    expect(commits).toBe(0)
    await buffer.runNext(signal, async (run) => {
      expect(run.recovery).toBe(reason)
      expect(run.head.block.hash).toBe(
        reason === "storage-gap" ? one.hash : two.hash,
      )
      return () => {
        commits++
      }
    })
    expect(commits).toBe(1)
  },
)
test("deadline expiry during synchronous work leaves the commit unentered", async () => {
  const f = new RpcFixture()
  let now = 0
  const buffer = new BestHeadBuffer(
    pins(f),
    { maxBufferedHeads: 3, evaluationTimeoutMs: 1000 },
    () => now,
  )
  buffer.observe({ kind: "best", block: f.base, observedAt: 10 })
  let commits = 0
  const signal = AbortSignal.timeout(2000)
  await expect(
    buffer.runNext(signal, async () => {
      now = 1000
      return () => {
        commits++
      }
    }),
  ).rejects.toThrow("deadline")
  expect(commits).toBe(0)
  await buffer.runNext(signal, async (run) => {
    expect([run.recovery, run.head.observedAt]).toEqual(["retry", 10])
    return () => {
      commits++
    }
  })
  expect(commits).toBe(1)
})

test("a skipped best-head interval selects the latest head for reconciliation", async () => {
  const f = new RpcFixture()
  const tip = f.block(3, f.block(2, f.base))
  const buffer = new BestHeadBuffer(pins(f), {
    maxBufferedHeads: 8,
    evaluationTimeoutMs: 1000,
  })
  buffer.observe({ kind: "best", block: f.base, observedAt: 1 })
  expect(buffer.observe({ kind: "best", block: tip, observedAt: 3 })).toBe(
    "head-gap",
  )
  await buffer.runNext(AbortSignal.timeout(2000), async (run) => {
    expect(run.head.block.hash).toBe(tip.hash)
    return () => {
      expect(run.pin.signal.aborted).toBe(false)
    }
  })
})

test("buffered heads keep their pins and trusted writes until evaluation, including after finality", async () => {
  const node = new RpcFixture()
  const one = node.block(2, node.base)
  const two = node.block(3, one)
  const three = node.block(4, two)
  const signal = AbortSignal.timeout(3000)
  const source = await openStateSource(
    {
      provider: node.provider,
      expectedGenesisHash: node.base.hash,
      trustStorageFeed: true,
    },
    signal,
  )
  const buffer = new BestHeadBuffer(source, {
    maxBufferedHeads: 4,
    evaluationTimeoutMs: 1000,
  })
  try {
    for (const block of [one, two, three]) {
      node.announce(block)
      node.writes(block, [["0xaa", "0x01"]])
      node.select(block)
      for await (const event of source.heads(signal)) {
        if (event.kind === "best" && event.block.hash === block.hash) {
          buffer.observe(event)
          break
        }
      }
    }
    node.finalize(one)
    node.finalize(two)
    node.finalize(three)
    for await (const event of source.heads(signal))
      if (event.kind === "finalized" && event.block.hash === three.hash) break
    const seen: string[] = []
    while (
      await buffer.runNext(signal, async (run) => {
        const id = run.pin.block.hash
        const feed = await source.writesAt(
          id,
          { keys: [], mainTriePrefixes: ["0xaa"] },
          0,
          signal,
        )
        expect(feed.covered).toEqual({ keys: [], mainTriePrefixes: ["0xaa"] })
        expect(feed.changes).toHaveLength(1)
        return () => {
          seen.push(id)
        }
      })
    ) {}
    expect(seen).toEqual([one.hash, two.hash, three.hash])
    const unpinned = node.requests
      .filter((req) => req.method === "chainHead_v1_unpin")
      .flatMap((req) => req.params?.[1] ?? [])
    expect(unpinned).toContain(one.hash)
    expect(unpinned).toContain(two.hash)
  } finally {
    buffer.clear()
    source.close()
  }
})

test("a feed gap transfers the pending head lease before releasing the old queue", async () => {
  const node = new RpcFixture()
  const source = pins(node)
  let held = 0
  let retired = false
  source.retainBlock = () => {
    if (retired && !held) throw new Error("No remaining pin")
    held++
    return () => {
      held--
    }
  }
  const buffer = new BestHeadBuffer(source, {
    maxBufferedHeads: 2,
    evaluationTimeoutMs: 1000,
  })
  buffer.observe({ kind: "best", block: node.base, observedAt: 0 })
  retired = true
  expect(buffer.observe({ kind: "storage-gap" })).toBe("storage-gap")
  expect(held).toBe(1)
  await buffer.runNext(AbortSignal.timeout(1000), async (run) => {
    expect(run.recovery).toBe("storage-gap")
    return () => undefined
  })
  expect(held).toBe(0)
})
