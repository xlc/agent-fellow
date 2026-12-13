import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { monitorPayload } from "../../src/core/observations.ts"
import { openDatabase } from "../../src/db/connection.ts"
import { openCoreDatabase, recordFrame } from "../../src/db/core-repository.ts"
import {
  actions,
  attempts,
  incidents,
  observations,
} from "../../src/db/core-schema.ts"
import { openStateRepository } from "../../src/db/state-repository.ts"
import { genesis, monitorReplayFixture } from "../fixtures/monitor-replay.ts"

function openPreObservationDatabase(path: string, directory: string) {
  const source = fileURLToPath(new URL("../../drizzle/core/", import.meta.url))
  const journal = JSON.parse(
    readFileSync(join(source, "meta", "_journal.json"), "utf8"),
  ) as { entries: { tag: string }[] }
  const upgrade = journal.entries.findIndex(
    ({ tag }) => tag === "0010_core_observation_payloads",
  )
  if (upgrade < 0) throw new Error("Observation migration is missing")
  journal.entries = journal.entries.slice(0, upgrade)
  const migrations = join(directory, "migrations")
  mkdirSync(join(migrations, "meta"), { recursive: true })
  writeFileSync(
    join(migrations, "meta", "_journal.json"),
    JSON.stringify(journal),
  )
  for (const { tag } of journal.entries)
    copyFileSync(join(source, `${tag}.sql`), join(migrations, `${tag}.sql`))
  return openDatabase(path, migrations, () => {})
}

test("core receipt and action history survive reopen as one transaction", () => {
  const dir = mkdtempSync(join(tmpdir(), "fellow-core-"))
  const path = join(dir, "agent.sqlite")
  const { result } = monitorReplayFixture()
  try {
    const core = openPreObservationDatabase(path, dir)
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
        monitorPayload(result),
      )
      expect(recordFrame(reopened, result)).toBe(false)
      expect(reopened.db.select().from(actions).get()?.evidence).toBe(result.id)
      expect(reopened.db.select().from(attempts).get()?.status).toBe("running")
      expect(reopened.native.query("PRAGMA foreign_key_check").all()).toEqual(
        [],
      )
    } finally {
      reopened.close()
    }
    expect(() =>
      openStateRepository(path, genesis),
    ).toThrowErrorMatchingSnapshot()
    const monitorPath = join(dir, "monitor.sqlite")
    openStateRepository(monitorPath, genesis).close()
    expect(() => openCoreDatabase(monitorPath)).toThrowErrorMatchingSnapshot()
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

test("a durable frame commits once with its effects and a failed correction replays after restart", () => {
  const { result, correction, replacement } = monitorReplayFixture()
  const dir = mkdtempSync(join(tmpdir(), "fellow-receipts-"))
  const path = join(dir, "agent.sqlite")
  let core = openCoreDatabase(path)
  const effects: string[] = []
  try {
    expect(
      recordFrame(core, result, {
        apply(row) {
          effects.push(row.id)
          expect(row.observedAt).toBe(result.observedAt)
        },
      }),
    ).toBe(true)
    expect(() =>
      recordFrame(core, correction, {
        apply() {
          throw new Error("Rule write failed")
        },
      }),
    ).toThrowErrorMatchingSnapshot()
    expect(
      core.db
        .select()
        .from(observations)
        .all()
        .map((row) => [row.id, row.orphaned]),
    ).toEqual([[result.id, false]])
    core.close()
    core = openCoreDatabase(path)
    expect(
      recordFrame(core, result, {
        apply() {
          throw new Error("Unexpected replay effect")
        },
      }),
    ).toBe(false)
    expect(() =>
      recordFrame(core, { ...result, revision: "different" }),
    ).toThrowErrorMatchingSnapshot()
    expect(
      recordFrame(core, correction, {
        apply(row) {
          expect(row.checkId).toBe(result.checkId)
          expect(row.revision).toBe(result.revision)
          expect(row.observedAt).toBe(2000)
          effects.push(row.id)
        },
        receivedAt: 2000,
      }),
    ).toBe(true)
    expect(
      recordFrame(core, replacement, {
        apply(row) {
          effects.push(row.id)
        },
      }),
    ).toBe(true)
    expect(
      recordFrame(core, correction, {
        apply() {
          throw new Error("Unexpected correction replay effect")
        },
      }),
    ).toBe(false)
    expect(
      core.db
        .select()
        .from(observations)
        .all()
        .map((row) => [row.id, row.orphaned]),
    ).toEqual([
      [result.id, true],
      [correction.id, false],
      [replacement.id, false],
    ])
    expect(() =>
      recordFrame(core, { ...result, id: "late" }),
    ).toThrowErrorMatchingSnapshot()
    expect(() =>
      recordFrame(core, { ...replacement, id: "second" }),
    ).toThrowErrorMatchingSnapshot()
    expect(
      recordFrame(core, {
        ...replacement,
        checkId: "another",
        id: "another-check",
      }),
    ).toBe(true)
    expect(effects).toEqual([result.id, correction.id, replacement.id])
  } finally {
    core.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
