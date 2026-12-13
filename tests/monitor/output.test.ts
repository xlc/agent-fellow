import { expect, test } from "bun:test"
import type { BlockRef } from "../../src/chain/source.ts"
import type { MonitorFrame } from "../../src/core/protocol.ts"
import { openStateRepository } from "../../src/db/state-repository.ts"
import { MonitorOutput } from "../../src/monitor/output.ts"
import {
  genesis,
  monitorReplayFixture,
  otherGenesis,
} from "../fixtures/monitor-replay.ts"

test("a blocked pipe retains fork evidence, drops obsolete readiness and replays unacknowledged IDs", async () => {
  const repo = openStateRepository(":memory:", genesis)
  const { result } = monitorReplayFixture()
  const block: BlockRef = {
    ...result.block,
    parentHash: genesis,
    stateRoot: genesis,
  }
  const best = {
    block,
    watch: { keys: [], mainTriePrefixes: [] },
    runtimes: [],
  }
  const base = {
    ...best,
    block: { ...block, hash: block.parentHash, number: block.number - 1 },
  }
  const sibling: typeof best = {
    ...best,
    block: { ...block, hash: otherGenesis },
  }
  const edge = (to: BlockRef) => ({
    kind: "direct" as const,
    from: base,
    to,
    observations: [],
    undo: [],
  })
  const seen: MonitorFrame[] = []
  const blocked = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  try {
    const generation = repo.beginGeneration(block)
    repo.completeGeneration(generation, block.hash)
    const expected = repo.activateGeneration({
      expected: repo.readCheckpoint(),
      generation,
      best,
      finalized: base.block,
      changes: [],
      observations: [],
      path: [edge(block)],
      results: [result],
    })
    const output = new MonitorOutput(repo.outbox, async (bytes) => {
      const frame: MonitorFrame = JSON.parse(new TextDecoder().decode(bytes))
      seen.push(frame)
      if (frame.kind === "result" && frame.sequence === 1) {
        blocked.resolve()
        await release.promise
      }
    })
    await output.revoke()
    const first = output.publish(expected.sequence, {
      block: result.block,
      finalized: { hash: base.block.hash, number: base.block.number },
    })
    await blocked.promise
    const stale = output.revoke()
    const next = repo.commitTransition({
      expected,
      best: sibling,
      finalized: base.block,
      anchor: base.block,
      orphans: [repo.outbox.pending(1)[0]?.id ?? ""],
      path: [edge(sibling.block)],
      changes: [],
      results: [result],
    })
    const last = output.publish(next.sequence, {
      block: { hash: sibling.block.hash, number: sibling.block.number },
      finalized: { hash: base.block.hash, number: base.block.number },
    })
    release.resolve()
    await Promise.all([first, stale, last])
    expect(seen.map((f) => f.kind)).toEqual([
      "health",
      "result",
      "correction",
      "result",
      "health",
    ])
    expect(seen.at(-1)).toMatchObject({
      state: {
        kind: "ready",
        sequence: 2,
        block: { hash: otherGenesis, number: block.number },
      },
    })
    const results = seen.filter((f) => f.kind === "result")
    const acked = results[0]
    if (!acked) throw new Error("Missing result")
    repo.outbox.acknowledge({ version: 1, kind: "ack", genesis, id: acked.id })
    const replay: MonitorFrame[] = []
    const fresh = new MonitorOutput(repo.outbox, async (bytes) => {
      replay.push(JSON.parse(new TextDecoder().decode(bytes)))
    })
    await fresh.revoke()
    await fresh.publish(next.sequence, null)
    expect(replay).toEqual(
      seen.filter(
        (frame, index) =>
          index === 0 ||
          frame.kind === "correction" ||
          (frame.kind === "result" && frame.sequence === 2),
      ),
    )
    await output.revoke()
    expect(seen.at(-1)).toMatchObject({ state: { kind: "ineligible" } })
  } finally {
    release.resolve()
    repo.close()
  }
})

test("finishing a new evaluation suppresses an older ready marker behind a blocked write", async () => {
  const repo = openStateRepository(":memory:", genesis)
  const outputFrames: MonitorFrame[] = []
  const hold = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  const output = new MonitorOutput(repo.outbox, async (bytes) => {
    const frame: MonitorFrame = JSON.parse(new TextDecoder().decode(bytes))
    outputFrames.push(frame)
    if (frame.kind === "evaluation" && frame.phase === "started") {
      entered.resolve()
      await hold.promise
    }
  })
  try {
    const start = output.evaluation("started")
    await entered.promise
    const { block } = monitorReplayFixture().result
    const last = output.publish(1, { block, finalized: block })
    const finish = output.evaluation("finished")
    hold.resolve()
    await Promise.all([start, last, finish])
    expect(outputFrames.map((f) => f.kind)).toEqual([
      "evaluation",
      "evaluation",
    ])
  } finally {
    hold.resolve()
    repo.close()
  }
})
