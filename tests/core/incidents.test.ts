import { expect, test } from "bun:test"
import type { DurableFrame } from "../../src/core/protocol.ts"
import { openCoreDatabase, recordFrame } from "../../src/db/core-repository.ts"
import { incidents, observations } from "../../src/db/core-schema.ts"
import type { CheckOutcome } from "../../src/types.ts"
import {
  monitorReplayFixture,
  otherGenesis,
} from "../fixtures/monitor-replay.ts"

test("incident identity survives nondecisive results, orphaned recovery and a deferred replacement", () => {
  const { result } = monitorReplayFixture()
  const core = openCoreDatabase(":memory:")
  const ok: CheckOutcome = {
    kind: "evaluated",
    status: "ok",
    message: "Balanced",
  }
  const deferred: CheckOutcome = {
    kind: "deferred",
    migrationId: "moving",
    reason: "Migrating",
  }
  let sequence = 0
  const put = (outcome: CheckOutcome, hash = result.block.hash) => {
    sequence++
    const frame = {
      ...result,
      id: `r-${sequence}`,
      sequence,
      block: { hash, number: sequence },
      outcome,
    }
    recordFrame(core, frame, () => undefined)
    return frame
  }
  const correct = (sources: DurableFrame[]) => {
    sequence++
    for (const source of sources) {
      const frame: DurableFrame = {
        version: 1 as const,
        kind: "correction" as const,
        genesis: result.genesis,
        sequence,
        block: { hash: otherGenesis, number: 1 },
        orphanedResultId: source.id,
        id: `c-${sequence}-${source.id}`,
      }
      expect(recordFrame(core, frame, () => undefined)).toBe(true)
      expect(recordFrame(core, frame, () => undefined)).toBe(false)
    }
  }
  const state = () => core.db.select().from(incidents).all()
  try {
    const first = put(result.outcome)
    const repeat = put({
      ...result.outcome,
      kind: "evaluated",
      status: "warning",
      message: "Still off",
    })
    const open = state()[0]
    if (!open) throw new Error("Expected an open incident")
    for (const outcome of [
      deferred,
      { kind: "unsupported", reason: "Unknown" },
      { kind: "execution-error", message: "Decoder" },
    ] as const)
      put(outcome)
    expect(state()).toEqual([open])
    const pass = put(ok)
    expect(state()[0]).toMatchObject({
      id: open.id,
      status: "resolved",
      resolution: pass.id,
    })
    const second = put(result.outcome)
    expect(state()[1]?.id).not.toBe(open.id)
    correct([pass, second])
    put(deferred)
    expect(state()).toMatchObject([
      { id: open.id, status: "open", resolution: null },
      { opening: second.id, status: "orphaned" },
    ])
    correct([first])
    expect(state()[0]).toMatchObject({
      id: open.id,
      status: "open",
      opening: first.id,
    })
    correct([repeat])
    expect(state().map((item) => item.status)).toEqual(["orphaned", "orphaned"])
    const selected = put(result.outcome, first.block.hash)
    expect(state()[2]).toMatchObject({ opening: selected.id, status: "open" })
    expect(
      core.db
        .select()
        .from(observations)
        .all()
        .find((row) => row.id === first.id),
    ).toMatchObject({
      incidentId: open.id,
      orphaned: true,
      blockHash: first.block.hash,
    })
  } finally {
    core.close()
  }
})

test("a surviving later pass resolves the original incident until that pass is also orphaned", () => {
  const core = openCoreDatabase(":memory:")
  const { result, correction } = monitorReplayFixture()
  try {
    const ok = {
      kind: "evaluated" as const,
      status: "ok" as const,
      message: "Recovered",
    }
    const p1 = { ...result, sequence: 3, id: "p1", outcome: ok }
    const p2 = { ...p1, sequence: 4, id: "p2" }
    const unrelated: DurableFrame = { ...result, genesis: otherGenesis }
    for (const frame of [result, unrelated, p1, p2])
      recordFrame(core, frame, () => undefined)
    const states = () => core.db.select().from(incidents).all()
    const original = states().find((i) => i.genesis === result.genesis)
    expect(original?.resolution).toBe(p1.id)
    recordFrame(
      core,
      { ...correction, sequence: 5, orphanedResultId: p1.id },
      () => undefined,
    )
    expect(states().find((i) => i.id === original?.id)?.resolution).toBe(p2.id)
    recordFrame(
      core,
      { ...correction, id: "c2", sequence: 6, orphanedResultId: p2.id },
      () => undefined,
    )
    expect(states().map((i) => [i.status, i.resolution])).toEqual([
      ["open", null],
      ["open", null],
    ])
  } finally {
    core.close()
  }
})
