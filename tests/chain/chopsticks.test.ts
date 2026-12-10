import { expect, test } from "bun:test"
import { createInterface } from "node:readline"
import { Readable } from "node:stream"
import { fileURLToPath } from "node:url"
import { openStateSource } from "../../src/chain/client.ts"
import { toHex } from "../../src/chain/rpc.ts"
import type { BlockRef, Hex } from "../../src/chain/source.ts"
import { openStateRepository } from "../../src/db/state-repository.ts"
import { BestHeadBuffer } from "../../src/monitor/head-buffer.ts"
import { downloadGeneration } from "../../src/monitor/snapshot.ts"
import { StateStore } from "../../src/monitor/state-store.ts"
import { prepareStorage } from "../../src/monitor/transition.ts"
import { RpcFixture } from "./rpc-fixture.ts"

test("reads Chopsticks sibling overlays under Node while Bun follows independent heads and finality", async () => {
  const subprocess = Bun.spawn(
    [
      "node",
      fileURLToPath(new URL("./chopsticks-fixture.ts", import.meta.url)),
    ],
    {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    },
  )
  const lines = createInterface({
    input: Readable.fromWeb(subprocess.stdout),
    crlfDelay: Infinity,
  })
  const responses = lines[Symbol.asyncIterator]()
  const branches = new Map<Hex, string>()
  async function call<T>(
    block: Hex,
    trie: Hex | null,
    request: object,
  ): Promise<T> {
    if (trie !== null || !branches.has(block))
      throw new Error("Unexpected fixture scope")
    subprocess.stdin.write(
      `${JSON.stringify({ branch: branches.get(block), ...request })}\n`,
    )
    await subprocess.stdin.flush()
    const { value, done } = await responses.next()
    if (done) throw new Error("Chopsticks fixture closed while serving a block")
    return JSON.parse(value)
  }
  const node = new RpcFixture({
    values: (block, trie, keys) => call(block, trie, { kind: "values", keys }),
    page: (block, trie, prefix, cursor, size) =>
      call(block, trie, { kind: "page", prefix, cursor, size }),
  })
  const left = node.block(2, node.base)
  const right = node.block(3, node.base)
  branches.set(node.base.hash, "common")
  branches.set(left.hash, "left")
  branches.set(right.hash, "right")
  const signal = AbortSignal.timeout(4500)
  try {
    const watch = { keys: [], mainTriePrefixes: ["0xaa" as const] }
    const source = await openStateSource(
      {
        expectedGenesisHash: node.base.hash,
        provider: node.provider,
        watch,
        pageSize: 2,
        trustStorageFeed: true,
      },
      signal,
    )
    const repo = openStateRepository(":memory:", node.base.hash)
    try {
      const events = source.heads(signal)[Symbol.asyncIterator]()
      expect((await events.next()).value).toMatchObject({
        kind: "finalized",
        block: { hash: node.base.hash },
      })
      expect((await events.next()).value).toMatchObject({
        kind: "best",
        block: { hash: node.base.hash },
      })
      const snapshot = (block: BlockRef) =>
        source.withBlock(block.hash, signal, async (pinned) => {
          const result: Record<string, Hex> = {}
          for await (const event of pinned.snapshot(watch)) {
            if (event.kind === "rows") {
              for (const { key, value } of event.rows) {
                if (value !== null) result[key] = toHex(value)
              }
            }
          }
          return result
        })
      const generation = await source.withBlock(node.base.hash, signal, (pin) =>
        downloadGeneration(repo, pin, watch, 1),
      )
      const store = new StateStore(repo.iterateState(generation))
      const cached = () =>
        Object.fromEntries(
          [...store.scanPrefix({ childTrie: null, prefix: "0xaa" })].map(
            ({ key, value }) => [key, value === null ? null : toHex(value)],
          ),
        )
      const buffer = new BestHeadBuffer(source, {
        maxBufferedHeads: 2,
        evaluationTimeoutMs: 1500,
      })
      const transition = async (previous: BlockRef, next: BlockRef) => {
        buffer.observe(source.getBestObservation())
        await buffer.runNext(signal, async (run) => {
          expect(run.pin.block.hash).toBe(next.hash)
          const changes = await prepareStorage(
            source,
            run.pin,
            { block: previous, watch, runtimes: [] },
            watch,
            store,
            0,
          )
          return () => {
            store.applyTransition(changes)
          }
        })
      }
      expect(cached()).toEqual(await snapshot(node.base))
      node.announce(left)
      node.announce(right)
      node.writes(left, [
        ["0xaa01", "0x10"],
        ["0xaa03", "0x30"],
      ])
      node.select(left)
      expect((await events.next()).value).toMatchObject({
        kind: "best",
        block: { hash: left.hash },
      })
      const requestsBeforeFeed = node.requests.length
      await transition(node.base, left)
      expect(
        node.requests
          .slice(requestsBeforeFeed)
          .some((request) => request.method === "state_getKeysPaged"),
      ).toBe(false)
      expect(cached()).toEqual(await snapshot(left))
      expect(cached()).toEqual({
        "0xaa01": "0x10",
        "0xaa02": "0xff",
        "0xaa03": "0x30",
      })
      node.select(right)
      expect((await events.next()).value).toMatchObject({
        kind: "best",
        block: { hash: right.hash },
      })
      await transition(left, right)
      expect(cached()).toEqual(await snapshot(right))
      expect(cached()).toEqual({
        "0xaa01": "0x20",
        "0xaa04": "0x40",
      })
      expect(source.getFinalizedHead().hash).toBe(node.base.hash)
      node.finalize(right, [left])
      expect((await events.next()).value).toMatchObject({
        kind: "finalized",
        block: { hash: right.hash },
      })
      await events.return?.()
    } finally {
      repo.close()
      source.close()
    }
  } finally {
    await subprocess.stdin.end()
    lines.close()
    expect(await subprocess.exited).toBe(0)
  }
})
