import { expect, test } from "bun:test"
import {
  type MigrationPhase,
  migrationHealth,
  observeMigration,
} from "../../src/runtime/migrations.ts"
import { RpcFixture } from "../chain/rpc-fixture.ts"

test("migration progress retains its deadline across duplicate heads and resets it after a gap", () => {
  const f = new RpcFixture()
  const b = f.block(2, f.base)
  const c = f.block(3, b)
  const side = f.block(4, b)
  const phase: MigrationPhase = {
    kind: "running",
    id: "balances",
    startedAt: null,
    progress: "first",
  }
  const first = observeMigration(phase, f.base, 100, null, false)
  const prior = observeMigration(phase, b, 109, first, true)
  const stalled = observeMigration(phase, c, 110, prior, true)
  expect(migrationHealth(stalled, 10)).toMatchObject({
    status: "warning",
    details: { startedAt: null, elapsedMs: 10 },
  })
  expect(observeMigration(phase, b, 130, prior, false)).toEqual(prior)
  const moved = observeMigration(
    { ...phase, progress: "second" },
    side,
    111,
    prior,
    true,
  )
  expect(migrationHealth(moved, 10)).toMatchObject({
    status: "ok",
    details: { elapsedMs: 0 },
  })
  const afterGap = observeMigration(phase, c, 200, prior, false)
  expect(afterGap.progressSince).toBe(200)
  expect(afterGap.phase).toEqual(phase)
  expect(observeMigration(phase, c, 201, first, true).progressSince).toBe(201)
})

test("missing progress, verified restarts, and explicit failure keep their own outcomes", () => {
  const f = new RpcFixture()
  const b = f.block(2, f.base)
  const phase: MigrationPhase = {
    kind: "running",
    id: "balances",
    startedAt: 0,
    progress: "first",
  }
  const first = observeMigration(phase, f.base, 100, null, false)
  const next = (phase: MigrationPhase) =>
    observeMigration(phase, b, 120, first, true)
  expect(next({ ...phase, startedAt: 1 }).progressSince).toBe(120)
  expect(next({ ...phase, startedAt: null }).phase).toEqual(phase)
  const pending = observeMigration(
    { ...phase, kind: "pending" },
    f.base,
    80,
    null,
    false,
  )
  const running = observeMigration(
    { ...phase, startedAt: null },
    b,
    120,
    pending,
    true,
  )
  expect(running.phase).toEqual(phase)
  expect(running.progressSince).toBe(120)
  expect(migrationHealth(next({ ...phase, progress: null }), 10).kind).toBe(
    "unsupported",
  )
  expect(
    migrationHealth(next({ kind: "unknown", reason: "Ambiguous cursor" })).kind,
  ).toBe("unsupported")
  expect(
    migrationHealth(next({ kind: "stuck", id: "balances" })),
  ).toMatchObject({ status: "error" })
  expect(
    migrationHealth(next({ kind: "complete", id: "balances" })),
  ).toMatchObject({ status: "ok" })
})
