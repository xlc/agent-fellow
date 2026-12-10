import { and, eq, sql } from "drizzle-orm"
import type { Notification } from "../config.ts"
import type { DatabaseConnection } from "../db/connection.ts"
import { actions, attempts } from "../db/core-schema.ts"
import {
  type NotificationRequest,
  type NotificationResult,
  notificationDeliverySchema,
  notificationRequestSchema,
  reconcileRequest,
} from "../notifications/protocol.ts"
import { orphanCorrection, queueAcceptedCorrection } from "./alerts.ts"

/** Claim one due action and freeze the external request before leaving SQLite. */
export function claimNotification(
  core: DatabaseConnection,
  now: number,
): NotificationRequest | null {
  return core.native
    .transaction(() => {
      const action = core.db
        .select()
        .from(actions)
        .where(
          and(
            sql`${actions.kind} IN ('notify','correction')`,
            sql`${actions.status} IN ('pending','unknown')`,
            sql`${actions.nextAttemptAt}<=${now}`,
          ),
        )
        .orderBy(
          sql`CASE WHEN ${actions.kind}='correction' THEN 0 ELSE 1 END`,
          actions.nextAttemptAt,
          actions.id,
        )
        .limit(1)
        .get()
      if (!action) return null
      const delivery = notificationDeliverySchema.parse(action.intent)
      const attemptId = crypto.randomUUID()
      let request: NotificationRequest
      if (action.status === "unknown") {
        const prior = core.db
          .select({ request: attempts.request })
          .from(attempts)
          .where(
            and(
              eq(attempts.actionId, action.id),
              eq(attempts.status, "unknown"),
            ),
          )
          .orderBy(sql`rowid DESC`)
          .limit(1)
          .get()
        const original = notificationRequestSchema.parse(prior?.request)
        if (original.operation !== "send")
          throw new Error("Expected an uncertain send")
        request = reconcileRequest(original, attemptId)
      } else {
        const correction = orphanCorrection(core, delivery)
        if (correction && delivery.notice.kind === "alert")
          delivery.notice.branch = {
            kind: "orphaned",
            replacement: correction.block,
          }
        request = { ...delivery, attemptId, operation: "send" }
      }
      core.db
        .insert(attempts)
        .values({
          id: attemptId,
          actionId: action.id,
          startedAt: now,
          status: "running",
          request,
        })
        .run()
      core.db
        .update(actions)
        .set({ status: "running", nextAttemptAt: null })
        .where(eq(actions.id, action.id))
        .run()
      return request
    })
    .immediate()
}

export function finishNotification(
  core: DatabaseConnection,
  attemptId: string,
  result: NotificationResult,
  retry: Notification["retry"] | undefined,
  now: number,
) {
  return core.native
    .transaction(() => {
      const attempt = core.db
        .select()
        .from(attempts)
        .where(eq(attempts.id, attemptId))
        .get()
      if (attempt?.status !== "running") return false
      const action = core.db
        .select()
        .from(actions)
        .where(eq(actions.id, attempt.actionId))
        .get()
      if (!action || action.kind === "pause")
        throw new Error("Expected a notification action")
      const request = notificationRequestSchema.parse(attempt.request)
      core.db
        .update(attempts)
        .set({ status: result.status, finishedAt: now, receipt: result })
        .where(eq(attempts.id, attemptId))
        .run()
      let status: typeof actions.$inferSelect.status = "failed"
      let nextAttemptAt: number | null = null
      if (result.status === "delivered") {
        status = "done"
        const correction = orphanCorrection(core, request)
        if (correction)
          queueAcceptedCorrection(
            core,
            action,
            request,
            result,
            correction,
            now,
          )
      } else if (result.status === "unknown") {
        status = "unknown"
        if (request.operation === "send") nextAttemptAt = now
      } else if (result.status === "retryable" && retry) {
        const sends =
          core.db
            .select({ n: sql<number>`count(*)` })
            .from(attempts)
            .where(
              and(
                eq(attempts.actionId, action.id),
                sql`json_extract(${attempts.request},'$.operation')='send'`,
              ),
            )
            .get()?.n ?? 0
        if (sends <= retry.attempts) {
          status = "pending"
          const delay = Math.min(
            retry.maxDelayMs,
            retry.initialDelayMs * 2 ** (sends - 1),
          )
          nextAttemptAt = Math.min(
            Number.MAX_SAFE_INTEGER,
            now + Math.max(delay, result.retryAfterMs ?? 0),
          )
        }
      }
      core.db
        .update(actions)
        .set({ status, nextAttemptAt })
        .where(eq(actions.id, action.id))
        .run()
      return true
    })
    .immediate()
}

/** Run once on startup, before this core starts claiming work. A lookup interrupted
 * after its claim leaves the original submission for operator review. */
export function recoverNotifications(core: DatabaseConnection, now: number) {
  return core.native
    .transaction(() => {
      const interrupted = core.db
        .select({
          id: attempts.id,
          actionId: actions.id,
          request: attempts.request,
        })
        .from(actions)
        .innerJoin(attempts, eq(attempts.actionId, actions.id))
        .where(
          and(
            eq(actions.status, "running"),
            sql`${actions.kind} IN ('notify','correction')`,
            eq(attempts.status, "running"),
          ),
        )
        .all()
      for (const row of interrupted) {
        const request = notificationRequestSchema.parse(row.request)
        core.db
          .update(attempts)
          .set({ status: "unknown", finishedAt: now })
          .where(eq(attempts.id, row.id))
          .run()
        core.db
          .update(actions)
          .set({
            status: "unknown",
            nextAttemptAt: request.operation === "send" ? now : null,
          })
          .where(eq(actions.id, row.actionId))
          .run()
      }
      return interrupted.length
    })
    .immediate()
}
