import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openCoreDatabase } from "../../src/db/core-repository.ts"
import {
  actions,
  attempts,
  incidents,
  observations,
} from "../../src/db/core-schema.ts"
import { openStateRepository } from "../../src/db/state-repository.ts"
import { genesis, monitorReplayFixture } from "../fixtures/monitor-replay.ts"

test("core receipt and action history survive reopen as one transaction", () => {
  const dir = mkdtempSync(join(tmpdir(), "fellow-core-"))
  const path = join(dir, "agent.sqlite")
  const { result } = monitorReplayFixture()
  try {
    const core = openCoreDatabase(path)
    try {
      const receipt: typeof observations.$inferInsert = {
        genesis,
        id: result.id,
        sequence: result.sequence,
        blockHash: result.block.hash,
        blockNumber: result.block.number,
        checkId: result.checkId,
        revision: result.revision,
        observedAt: result.observedAt,
        payload: result,
      }
      const incident = {
        id: "incident-1",
        genesis,
        checkId: result.checkId,
        opening: result.id,
        status: "open",
      } as const
      const action = {
        id: "alert",
        dedupKey: "incident-1:ops",
        incidentId: incident.id,
        ruleId: "on-error",
        genesis,
        evidence: result.id,
        kind: "notify",
        destination: "ops",
        intent: { message: "provisional alert" },
        status: "pending",
        nextAttemptAt: result.observedAt,
      } as const
      const record = core.native.transaction((duplicate: boolean) => {
        core.db.insert(observations).values(receipt).run()
        core.db.insert(incidents).values(incident).run()
        core.db.insert(actions).values(action).run()
        if (duplicate)
          core.db
            .insert(actions)
            .values({ ...action, id: "another" })
            .run()
      })
      expect(() => record(true)).toThrow()
      expect(core.db.select().from(observations).all()).toEqual([])
      record(false)
      expect(() =>
        core.db
          .insert(incidents)
          .values({ ...incident, id: "second-open" })
          .run(),
      ).toThrow()
      core.db
        .insert(attempts)
        .values({
          id: "attempt-1",
          actionId: action.id,
          startedAt: result.observedAt,
          status: "running",
          request: { source: result.id },
        })
        .run()
    } finally {
      core.close()
    }
    const reopened = openCoreDatabase(path)
    try {
      expect(reopened.db.select().from(observations).get()?.payload).toEqual(
        result,
      )
      expect(reopened.db.select().from(actions).get()?.evidence).toBe(result.id)
      expect(reopened.db.select().from(attempts).get()?.status).toBe("running")
    } finally {
      reopened.close()
    }
    expect(() => openStateRepository(path, genesis)).toThrow(
      "not a monitor database",
    )
    const monitorPath = join(dir, "monitor.sqlite")
    openStateRepository(monitorPath, genesis).close()
    expect(() => openCoreDatabase(monitorPath)).toThrow("not a migrated core")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("recover a core database interrupted before its first migration transaction", () => {
  const dir = mkdtempSync(join(tmpdir(), "fellow-core-startup-"))
  const path = join(dir, "agent.sqlite")
  try {
    const interrupted = new Database(path)
    interrupted.run(
      "CREATE TABLE __drizzle_migrations(id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)",
    )
    interrupted.close()
    const recovered = openCoreDatabase(path)
    try {
      expect(recovered.db.select().from(observations).all()).toEqual([])
    } finally {
      recovered.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
