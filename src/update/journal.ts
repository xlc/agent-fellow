import { Database } from "bun:sqlite"
import { sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/bun-sqlite"
import type { NotificationResult } from "../notifications/protocol.ts"
import type { UpdateIdentity, UpdateReply, UpdateRequest } from "./protocol.ts"

type ActivePhase = "queued" | "installing" | "starting"
type TerminalPhase = "current" | "updated" | "failed"
type Phase = ActivePhase | TerminalPhase
export type Candidate = { reference: string; imageId: string; revision: string }
export type UpdateJob = {
  id: string
  phase: ActivePhase
  queuedAt: number
  reference: string | null
  imageId: string | null
  revision: string | null
  project: string | null
  volume: string | null
  deadline: number | null
}

const summaries: Record<Phase, string> = {
  queued: "Update requested",
  installing: "Replacing Agent Fellow",
  starting: "Waiting for Agent Fellow to start",
  current: "Already running the current release",
  updated: "Agent Fellow updated and started",
  failed: "Update failed",
}
const summary = (phase: Phase, id: string) =>
  `${summaries[phase]} · ${id.slice(0, 8)}`
const selectActive = sql`
  SELECT id,phase,queuedAt,reference,imageId,revision,project,volume,deadline FROM jobs
  WHERE phase IN ('queued','installing','starting')
`

export function openUpdateJournal(path: string) {
  const native = new Database(path, { create: true, strict: true })
  native.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      phase TEXT NOT NULL,
      queuedAt INTEGER NOT NULL,
      providerId TEXT NOT NULL,
      ownerUserId TEXT NOT NULL,
      destination TEXT NOT NULL,
      reference TEXT,
      imageId TEXT,
      revision TEXT,
      project TEXT,
      volume TEXT,
      deadline INTEGER,
      result TEXT,
      delivery TEXT,
      due INTEGER,
      lease TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      receipt TEXT
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS one_active_job ON jobs ((1))
      WHERE phase IN ('queued','installing','starting');
    CREATE TABLE IF NOT EXISTS events (
      provider TEXT NOT NULL,
      event TEXT NOT NULL,
      job TEXT NOT NULL REFERENCES jobs(id),
      PRIMARY KEY (provider,event)
    ) STRICT;
  `)
  const db = drizzle({ client: native })
  const active = () => db.all<UpdateJob>(selectActive)[0] ?? null
  const latest = () =>
    db.all<{ id: string; phase: Phase; delivery: string | null }>(sql`
      SELECT id,phase,delivery FROM jobs ORDER BY rowid DESC LIMIT 1
    `)[0]
  const complete = (
    id: string,
    phase: TerminalPhase,
    detail: string,
    now: number,
  ) => {
    const text = `${summary(phase, id)}\n${detail}`
    db.run(sql`UPDATE jobs SET phase=${phase}, result=${text}, delivery='pending', due=${now}
      WHERE id=${id} AND phase IN ('queued','installing','starting')`)
  }

  return {
    active,
    complete,
    close: () => native.close(),
    status() {
      const last = latest()
      if (!last) return
      const status = summary(last.phase, last.id)
      return last.delivery === "unknown" || last.delivery === "permanent"
        ? `${status} · Chat delivery ${last.delivery === "unknown" ? "uncertain" : "failed"}`
        : status
    },
    enqueue(identity: UpdateIdentity, now: number) {
      return db.transaction(
        (tx) => {
          const { providerId, eventId, ownerUserId, destination } = identity
          const prior = tx.all<{ id: string; phase: Phase }>(sql`
            SELECT jobs.id,jobs.phase FROM events JOIN jobs ON events.job=jobs.id
            WHERE provider=${providerId} AND event=${eventId}
          `)[0]
          if (prior) return summary(prior.phase, prior.id)
          const pending = tx.all<UpdateJob>(selectActive)[0]
          const id = pending?.id ?? crypto.randomUUID()
          if (!pending)
            tx.run(sql`INSERT INTO jobs (id,phase,queuedAt,providerId,ownerUserId,destination)
              VALUES (${id},'queued',${now},${providerId},${ownerUserId},${destination})`)
          tx.run(
            sql`INSERT INTO events (provider,event,job) VALUES (${providerId},${eventId},${id})`,
          )
          return pending
            ? `Update already in progress · ${id.slice(0, 8)}`
            : summary("queued", id)
        },
        { behavior: "immediate" },
      )
    },
    install(
      id: string,
      candidate: Candidate,
      { project, volume }: { project: string; volume: string },
    ) {
      db.run(sql`UPDATE jobs SET phase='installing', reference=${candidate.reference},
        imageId=${candidate.imageId}, revision=${candidate.revision}, project=${project}, volume=${volume}
        WHERE id=${id} AND phase='queued'`)
    },
    starting(id: string, deadline: number) {
      db.run(
        sql`UPDATE jobs SET phase='starting', deadline=${deadline} WHERE id=${id} AND phase='installing'`,
      )
    },
    poll({ startup }: Extract<UpdateRequest, { kind: "poll" }>, now: number) {
      return db.transaction(
        (tx) => {
          const job = startup && tx.all<UpdateJob>(selectActive)[0]
          if (
            job?.phase === "starting" &&
            job.deadline !== null &&
            now < job.deadline &&
            startup?.attempt === job.id &&
            startup.revision === job.revision
          )
            complete(job.id, "updated", startup.status, now)
          tx.run(
            sql`UPDATE jobs SET delivery='unknown' WHERE delivery='sending' AND due<=${now}`,
          )
          const lease = crypto.randomUUID()
          return tx.all<NonNullable<UpdateReply["delivery"]>>(sql`
            UPDATE jobs SET delivery='sending', lease=${lease}, due=${now + 120_000}, attempts=attempts+1
            WHERE id=(SELECT id FROM jobs WHERE delivery='pending' AND due<=${now} ORDER BY rowid LIMIT 1)
            RETURNING id AS job,lease,providerId,ownerUserId,destination,result AS text
          `)[0]
        },
        { behavior: "immediate" },
      )
    },
    finish(id: string, lease: string, result: NotificationResult, now: number) {
      const retryAt =
        now +
        Math.max(
          2000,
          result.status === "retryable" ? (result.retryAfterMs ?? 0) : 0,
        )
      const receipt =
        result.status === "delivered"
          ? (result.receipt?.messageId ?? null)
          : null
      const delivery = result.status === "retryable" ? "pending" : result.status
      db.run(sql`UPDATE jobs SET delivery=CASE
          WHEN ${delivery}='pending' AND attempts>=10 THEN 'permanent' ELSE ${delivery} END,
        due=${retryAt}, receipt=${receipt} WHERE id=${id} AND lease=${lease} AND delivery='sending'`)
    },
  }
}
