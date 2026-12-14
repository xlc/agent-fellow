import { and, eq, gt, inArray, isNull, lte, ne, sql } from "drizzle-orm"
import type { Hex } from "../types.ts"
import type { DatabaseConnection } from "./connection.ts"
import { eventProgress, eventScans } from "./monitor-schema.ts"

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

  record(scan: EventScan) {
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
      .select({ height: eventScans.height })
      .from(eventScans)
      .where(
        and(
          eq(eventScans.branch, "finalized"),
          isNull(eventScans.error),
          gt(eventScans.height, through),
        ),
      )
      .orderBy(eventScans.height)
      .limit(256)
      .all()
    for (const { height } of next) {
      if (height !== through + 1) break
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
