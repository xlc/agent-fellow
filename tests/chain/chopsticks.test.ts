import { expect, test } from "bun:test"
import { openStateSource } from "../../src/chain/client.ts"
import { toHex } from "../../src/chain/rpc.ts"
import type { BlockRef, Hex } from "../../src/chain/source.ts"
import { validateConfig } from "../../src/config.ts"
import { openStateRepository } from "../../src/db/state-repository.ts"
import { BestHeadBuffer } from "../../src/monitor/head-buffer.ts"
import { downloadGeneration } from "../../src/monitor/snapshot.ts"
import { StateStore } from "../../src/monitor/state-store.ts"
import { prepareStorage } from "../../src/monitor/transition.ts"
import { preflightRuntime } from "../../src/operator/runtime-preflight.ts"
import { loopback, root } from "../fixtures/service-rpc.ts"
import { chopsticksFork } from "./chopsticks-fork.ts"

test("preflight and monitor read Chopsticks sibling overlays at the requested hashes", async () => {
  const { node, left, right, reference, close } = chopsticksFork()
  const server = loopback(node)
  try {
    const genesis = node.base.hash
    const config = validateConfig(
      {
        chains: [
          {
            genesis,
            label: "Fixture",
            rpc: `ws://127.0.0.1:${server.port}`,
            monitor: {
              invariants: [
                {
                  module: "tests/fixtures/accounting-invariant.ts",
                  checks: [{ id: "fixture-accounting" }],
                },
              ],
            },
          },
        ],
      },
      root,
    )
    const report = await preflightRuntime(
      config,
      genesis,
      left.hash,
      AbortSignal.timeout(3000),
    )
    expect(report.block.hash).toBe(left.hash)
    const total = (await reference(left.hash)).reduce(
      (sum, row) => sum + BigInt(row.value),
      0n,
    )
    expect(report.checks[0]?.outcome).toMatchObject({
      kind: "runnable",
      status: "error",
      details: { total: String(total) },
    })
    const signal = AbortSignal.timeout(4500)
    const watch = { keys: [], mainTriePrefixes: ["0xaa" as const] }
    const source = await openStateSource(
      {
        expectedGenesisHash: node.base.hash,
        provider: node.provider,
        probeWatch: () => watch,
        pageSize: 2,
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
            run.pin,
            { block: previous, watch },
            watch,
            store,
            { feed: source, waitMs: 0 },
          )
          return () => {
            store.applyTransition(changes)
          }
        })
      }
      async function verifyState(block: BlockRef) {
        const expected = Object.fromEntries(
          (await reference(block.hash)).map(({ key, value }) => [key, value]),
        )
        expect(await snapshot(block)).toEqual(expected)
        expect(cached()).toEqual(expected)
      }
      await verifyState(node.base)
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
      await verifyState(left)
      node.select(right)
      expect((await events.next()).value).toMatchObject({
        kind: "best",
        block: { hash: right.hash },
      })
      await transition(left, right)
      await verifyState(right)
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
    await server.stop(true)
    await close()
  }
}, 10_000)
