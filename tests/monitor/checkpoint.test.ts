import { expect, test } from "bun:test"
import { openStateSource } from "../../src/chain/client.ts"
import type { StorageChange } from "../../src/chain/source.ts"
import { openStateRepository } from "../../src/db/state-repository.ts"
import type { LoadedInvariant } from "../../src/invariants/definition.ts"
import { prepareColdStart } from "../../src/monitor/checkpoint.ts"
import { StateStore } from "../../src/monitor/state-store.ts"
import { InvariantRegistry } from "../../src/runtime/registry.ts"
import { RpcFixture } from "../chain/rpc-fixture.ts"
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
test("cold activation commits only the best result, with reverse state and migration evidence to finality", async () => {
  const f = new RpcFixture()
  f.base.tries.get(null)?.set("0xaa0001", "0x05")
  const mid = f.block(2, f.base)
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
    for await (const event of source.heads(signal))
      if (event.kind === "best" && event.block.hash === tip.hash) break
    const head = source.getBestObservation()
    const prepare = async (abandon: boolean) =>
      source.withBlock(head.block.hash, signal, async (pin) => {
        const activate = await prepareColdStart(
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
  } finally {
    source.close()
    repo.close()
  }
})
