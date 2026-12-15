import { and, eq, gt, inArray, lte, ne, sql } from "drizzle-orm"
import type { Hex } from "../types.ts"
import type { DatabaseConnection } from "./connection.ts"
import { eventGaps, eventProgress, eventScans } from "./monitor-schema.ts"

export type EventScan = typeof eventScans.$inferSelect
export type EventBranch = Pick<EventScan, "hash" | "branch">

export class EventHistory {
  constructor(private readonly connection: DatabaseConnection) {}

  private get db() {
    return this.connection.db
  }

  progress() {
    return this.db
      .select()
      .from(eventProgress)
      .where(eq(eventProgress.singleton, 1))
      .get()
  }

  read(hash: Hex) {
    return this.db
      .select()
      .from(eventScans)
      .where(eq(eventScans.hash, hash))
      .get()
  }

  provisional(after: number) {
    return this.db
      .select({
        hash: eventScans.hash,
        number: eventScans.height,
        branch: eventScans.branch,
      })
      .from(eventScans)
      .where(
        and(
          inArray(eventScans.branch, ["selected", "orphaned"]),
          gt(eventScans.height, after),
        ),
      )
      .all()
  }

  /** These mutations participate in the monitor writer's checkpoint transaction. */
  configure(enabled: boolean, height: number) {
    const current = this.progress()
    if ((current?.active ?? false) === enabled) return
    if (!enabled) {
      this.db.update(eventProgress).set({ active: false }).run()
      return
    }
    const start = Math.max(height, 1)
    const through = Math.max(start - 1, current?.through ?? 0)
    const progress = { start, through, active: true }
    this.db
      .insert(eventProgress)
      .values({ singleton: 1, ...progress })
      .onConflictDoUpdate({ target: eventProgress.singleton, set: progress })
      .run()
  }

  branches(changes: readonly EventBranch[]) {
    const updated = changes.flatMap(({ hash, branch }) =>
      this.db
        .update(eventScans)
        .set({ branch })
        .where(and(eq(eventScans.hash, hash), ne(eventScans.branch, branch)))
        .returning()
        .all(),
    )
    this.compact()
    return updated
  }

  dueGap(now: number) {
    return this.db
      .select()
      .from(eventGaps)
      .where(lte(eventGaps.retryAt, now))
      .orderBy(eventGaps.retryAt)
      .limit(1)
      .get()
  }

  recordGap(height: number, error: string, retryAt: number) {
    const progress = this.progress()
    if (!progress?.active || height > progress.through + 1)
      throw new Error("Unexpected transfer gap")
    this.gap(height, error, retryAt)
    if (height === progress.through + 1)
      this.db.update(eventProgress).set({ through: height }).run()
    this.compact()
  }

  // One delayed recovery read per finalized gap. Keep exhausted gaps for status.
  private gap(height: number, error: string, retryAt: number | null) {
    this.db
      .insert(eventGaps)
      .values({ height, error, retryAt })
      .onConflictDoUpdate({
        target: eventGaps.height,
        set: { error, retryAt: null },
      })
      .run()
  }

  record(scan: EventScan) {
    if (scan.branch === "finalized" && scan.error === null) {
      const recovered = this.db
        .delete(eventGaps)
        .where(eq(eventGaps.height, scan.height))
        .returning()
        .get()
      if (recovered && !scan.matches.length) return
    }
    const stored = this.db
      .insert(eventScans)
      .values(scan)
      .onConflictDoUpdate({
        target: eventScans.hash,
        set: scan,
        setWhere: sql`${eventScans.error} is not null`,
      })
      .returning()
      .get()
    this.compact()
    return stored
  }

  compact(): boolean {
    const progress = this.progress()
    if (!progress?.active) return false
    let through = progress.through
    const next = this.db
      .select({
        height: eventScans.height,
        error: eventScans.error,
        retryAt: eventScans.retryAt,
      })
      .from(eventScans)
      .where(
        and(eq(eventScans.branch, "finalized"), gt(eventScans.height, through)),
      )
      .orderBy(eventScans.height)
      .limit(256)
      .all()
    for (const { height, error, retryAt } of next) {
      if (height !== through + 1) break
      if (error !== null) this.gap(height, error, retryAt)
      through = height
    }
    if (through === progress.through) return false
    this.db.update(eventProgress).set({ through }).run()
    this.db
      .delete(eventScans)
      .where(
        and(lte(eventScans.height, through), sql`${eventScans.matches} = '[]'`),
      )
      .run()
    return true
  }
}
