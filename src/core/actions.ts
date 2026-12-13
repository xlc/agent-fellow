import { and, eq, isNotNull, ne, notInArray, or, sql } from "drizzle-orm"
import type { KnownIssue, Notification } from "../config.ts"
import type { DatabaseConnection } from "../db/connection.ts"
import { actions, attempts, observations } from "../db/core-schema.ts"
import {
  type NotificationRequest,
  type NotificationResult,
  notificationDeliverySchema,
  notificationRequestSchema,
  reconcileRequest,
} from "../notifications/protocol.ts"
import type { Hex } from "../types.ts"
import { orphanCorrection, queueAcceptedCorrection } from "./alerts.ts"
import { eventNotice, syncEventDelivery } from "./event-notices.ts"
import { hasConfiguredSuppression } from "./known-issues.ts"

const notificationEvidence = and(
  eq(observations.genesis, actions.genesis),
  eq(observations.id, actions.evidence),
)

type EventRoute = Pick<Notification, "id" | "providerId" | "destination">

function dispatchableNotifications(
  blockedMonitors: readonly Hex[],
  eventRoute?: EventRoute,
  eventsReady = true,
) {
  return and(
    sql`${actions.kind} IN ('notify','correction')`,
    sql`${actions.status} IN ('pending','unknown')`,
    sql`${observations.scriptState} IS NOT 'pending' AND ${observations.scriptState} IS NOT 'recheck'`,
    eventsReady
      ? undefined
      : or(isNotNull(actions.incidentId), ne(actions.status, "pending")),
    or(
      isNotNull(actions.incidentId),
      ne(actions.kind, "notify"),
      ne(actions.status, "pending"),
      eventRoute &&
        and(
          eq(actions.notificationProviderId, eventRoute.providerId),
          eq(actions.destination, eventRoute.destination),
          sql`json_extract(${actions.intent},'$.notificationId')=${eventRoute.id}`,
        ),
    ),
    blockedMonitors.length
      ? or(
          and(isNotNull(actions.incidentId), ne(actions.kind, "notify")),
          ne(actions.status, "pending"),
          isNotNull(observations.scriptState),
          notInArray(actions.genesis, [...blockedMonitors]),
        )
      : undefined,
  )
}

export function nextNotificationDue(
  core: DatabaseConnection,
  blockedMonitors: readonly Hex[] = [],
  eventRoute?: EventRoute,
  eventsReady = true,
) {
  return core.db
    .select({ due: sql<number | null>`min(${actions.nextAttemptAt})` })
    .from(actions)
    .innerJoin(observations, notificationEvidence)
    .where(dispatchableNotifications(blockedMonitors, eventRoute, eventsReady))
    .get()?.due
}

/** Claim one due action and freeze the external request before leaving SQLite. */
export function claimNotification(
  core: DatabaseConnection,
  now: number,
  knownIssues: readonly KnownIssue[] = [],
  blockedMonitors: readonly Hex[] = [],
  eventRoute?: EventRoute,
  eventsReady = true,
): { request: NotificationRequest; providerId: string | null } | null {
  return core.native
    .transaction(() => {
      const due = core.db
        .select({ action: actions, evidence: observations.payload })
        .from(actions)
        .innerJoin(observations, notificationEvidence)
        .where(
          and(
            dispatchableNotifications(blockedMonitors, eventRoute, eventsReady),
            sql`${actions.nextAttemptAt}<=${now}`,
          ),
        )
        .orderBy(
          sql`CASE WHEN ${actions.kind}='correction' THEN 0 ELSE 1 END`,
          actions.nextAttemptAt,
          actions.id,
        )
        .limit(1)
      let row = due.get()
      let event: ReturnType<typeof syncEventDelivery> | undefined
      // Pending sends can be dropped. Unknown sends still need reconciliation.
      while (row?.action.status === "pending") {
        if (row.evidence.kind === "event") {
          event = syncEventDelivery(core, row.evidence, now)
          const current = due.get()
          if (current?.action.id === row.action.id) break
          event = undefined
        } else if (
          row.action.kind === "notify" &&
          row.evidence.kind === "result" &&
          hasConfiguredSuppression(knownIssues, row.evidence)
        ) {
          core.db
            .update(actions)
            .set({ status: "superseded", nextAttemptAt: null })
            .where(eq(actions.id, row.action.id))
            .run()
        } else break
        row = due.get()
      }
      if (!row) return null
      const { action } = row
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
        const delivery = notificationDeliverySchema.parse(action.intent)
        if (event && delivery.notice.kind === "event")
          delivery.notice = eventNotice(
            event,
            delivery.notice.change,
            delivery.notice.originalDeliveryId,
          )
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
      return { request, providerId: action.notificationProviderId }
    })
    .immediate()
}

/** A null result records that the process stopped before it could persist a receipt. */
export function finishNotification(
  core: DatabaseConnection,
  attemptId: string,
  result: NotificationResult | null,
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
      const outcome = result?.status ?? "unknown"
      core.db
        .update(attempts)
        .set({ status: outcome, finishedAt: now, receipt: result })
        .where(eq(attempts.id, attemptId))
        .run()
      let status: typeof actions.$inferSelect.status = "failed"
      let nextAttemptAt: number | null = null
      if (result?.status === "delivered") {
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
      } else if (outcome === "unknown") {
        status = "unknown"
        if (request.operation === "send") nextAttemptAt = now
      } else if (result?.status === "retryable" && retry) {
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
      if (request.notice.kind === "event") {
        const evidence = core.db
          .select({ payload: observations.payload })
          .from(observations)
          .where(
            and(
              eq(observations.genesis, action.genesis),
              eq(observations.id, action.evidence),
            ),
          )
          .get()?.payload
        if (evidence?.kind !== "event")
          throw new Error("Missing transfer delivery evidence")
        syncEventDelivery(core, evidence, now)
      }
      return true
    })
    .immediate()
}

/** Run once on startup, before this core starts claiming work. A lookup interrupted
 * after its claim leaves the original submission for operator review. */
export function recoverNotifications(core: DatabaseConnection, now: number) {
  const interrupted = core.db
    .select({ id: attempts.id })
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
  for (const { id } of interrupted)
    finishNotification(core, id, null, undefined, now)
  return interrupted.length
}
