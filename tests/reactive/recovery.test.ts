import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { BlockRef, Hex } from "../../src/chain/source.ts"
import { openStateRepository } from "../../src/db/state-repository.ts"
import {
  accounts,
  full,
  mount,
  result,
  row,
  settled,
  setup,
} from "./fixture.ts"

const hash = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`

function evaluate(sdk: ReturnType<typeof setup>) {
  mount(sdk, "sum", (ctx) => {
    const sum = ctx.storage.map(accounts).sum("balances", BigInt)
    return ctx.computed("sum", () => result(sum.get()))
  })
  mount(sdk, "grouped-sum", (ctx) => {
    const groups = ctx.storage.groupSums(
      "grouped balances",
      accounts,
      (balance) => ["0x01", [BigInt(balance)]],
    )
    return ctx.computed("grouped sum", () =>
      result(groups.get("0x01")[0] ?? 0n),
    )
  })
}

test("rebuilds a settled graph from SQLite after the outcome and checkpoint commit fails", () => {
  const directory = mkdtempSync(join(tmpdir(), "agent-fellow-reactive-"))
  const genesis: BlockRef = {
    hash: hash(1),
    parentHash: hash(0),
    number: 0,
    stateRoot: hash(11),
  }
  const next: BlockRef = {
    hash: hash(2),
    parentHash: genesis.hash,
    number: 1,
    stateRoot: hash(12),
  }
  const base = { block: genesis, watch: full, runtimes: [] }
  const path = join(directory, "state.sqlite")
  try {
    const repo = openStateRepository(path, genesis.hash)
    try {
      const generation = repo.beginGeneration(genesis)
      repo.writeSnapshotBatch(generation, [row(1, 3)])
      repo.completeGeneration(generation, genesis.hash)
      const initial = repo.activateGeneration({
        expected: repo.readCheckpoint(),
        generation,
        best: base,
        finalized: genesis,
        path: [],
        changes: [],
        observations: [],
        results: [],
      })
      const sdk = setup(repo.iterateState(generation))
      try {
        const tentative = settled(
          sdk.settle(
            { blockHash: next.hash, covered: full },
            () => sdk.raw.applyTransition([row(1, 8)]),
            () => evaluate(sdk),
          ),
        )
        const outcome = tentative.outcomes.get("sum")
        if (!outcome) throw new Error("Missing result")
        expect(outcome).toEqual(result(8n))
        expect(tentative.outcomes.get("grouped-sum")).toEqual(outcome)
        expect(() =>
          repo.commitTransition({
            expected: initial,
            best: { ...base, block: next },
            finalized: genesis,
            anchor: genesis,
            path: [
              {
                kind: "direct",
                from: base,
                to: next,
                observations: [],
                undo: tentative.value.undo,
              },
            ],
            changes: tentative.value.changes,
            results: [
              {
                checkId: "invalid check id",
                revision: "1",
                runtime: "fixture",
                branch: "stable",
                observedAt: 1,
                outcome,
              },
            ],
          }),
        ).toThrowErrorMatchingSnapshot()
      } finally {
        sdk.dispose()
      }
    } finally {
      repo.close()
    }
    const reopened = openStateRepository(path, genesis.hash)
    try {
      const active = reopened.readCheckpoint().active
      if (!active) throw new Error("Missing durable checkpoint")
      expect(active.best.block).toEqual(genesis)
      expect(Array.from(reopened.outbox.pending(10))).toEqual([])
      expect(reopened.findRollback(next.hash)).toBeUndefined()
      const rebuilt = setup(reopened.iterateState(active.generation))
      try {
        const restored = settled(
          rebuilt.settle(
            { blockHash: active.best.block.hash, covered: active.best.watch },
            () => {},
            () => evaluate(rebuilt),
          ),
        )
        expect(restored.outcomes.get("sum")).toEqual(result(3n))
        expect(restored.outcomes.get("grouped-sum")).toEqual(result(3n))
      } finally {
        rebuilt.dispose()
      }
    } finally {
      reopened.close()
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
