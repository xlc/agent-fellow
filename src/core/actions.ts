import { and, eq, inArray, isNotNull, notInArray, or, sql } from "drizzle-orm"
import type { KnownIssue, Notification } from "../config.ts"
import type { DatabaseConnection } from "../db/connection.ts"
import { latestEvent } from "../db/core-repository.ts"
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
import { type EventRoutes, syncEventDelivery } from "./event-notices.ts"
import { hasConfiguredSuppression } from "./known-issues.ts"

const notificationEvidence = and(
  eq(observations.genesis, actions.genesis),
  eq(observations.id, actions.evidence),
)

type NotificationScope = {
  blockedMonitors?: readonly Hex[]
  eventDelivery?: readonly EventRoutes[]
}

function dispatchableNotifications({
  blockedMonitors = [],
  eventDelivery = [],
}: NotificationScope) {
  const belongsToIncident = isNotNull(actions.incidentId)
  const correction = eq(actions.kind, "correction")
  const matchesRoute = (
    route: NonNullable<EventRoutes["fixedTransferRoute"]>,
  ) =>
    and(
      eq(actions.notificationProviderId, route.providerId),
      eq(actions.destination, route.destination),
      sql`json_extract(${actions.intent},'$.notificationId')=${route.id}`,
    )
  const eventSendAllowed = or(
    ...eventDelivery.map(
      ({ genesis, fixedTransferRoute, statisticalRoute, decreaseRoute }) =>
        and(
          eq(actions.genesis, genesis),
          or(
            correction,
            fixedTransferRoute &&
              and(
                eq(actions.ruleId, "large-transfer"),
                matchesRoute(fixedTransferRoute),
              ),
            decreaseRoute &&
              and(
                eq(actions.ruleId, "balance-decrease"),
                matchesRoute(decreaseRoute),
              ),
            statisticalRoute &&
              and(
                inArray(actions.ruleId, ["balance-change", "balance-burst"]),
                matchesRoute(statisticalRoute),
              ),
          ),
        ),
    ),
  )
  const monitorSendAllowed = blockedMonitors.length
    ? or(
        and(belongsToIncident, correction),
        isNotNull(observations.scriptState),
        notInArray(actions.genesis, [...blockedMonitors]),
      )
    : undefined
  return and(
    sql`${actions.kind} IN ('notify','correction')`,
    sql`${actions.status} IN ('pending','unknown')`,
    sql`${observations.scriptState} IS NOT 'pending' AND ${observations.scriptState} IS NOT 'recheck'`,
    or(
      eq(actions.status, "unknown"),
      and(or(belongsToIncident, eventSendAllowed), monitorSendAllowed),
    ),
  )
}

export function nextNotificationDue(
  core: DatabaseConnection,
  scope: NotificationScope = {},
) {
  return core.db
    .select({ due: sql<number | null>`min(${actions.nextAttemptAt})` })
    .from(actions)
    .innerJoin(observations, notificationEvidence)
    .where(dispatchableNotifications(scope))
    .get()?.due
}

/** Claim one due action and freeze the external request before leaving SQLite. */
export function claimNotification(
  core: DatabaseConnection,
  now: number,
  {
    knownIssues = [],
    ...scope
  }: NotificationScope & {
    knownIssues?: readonly KnownIssue[]
  } = {},
): { request: NotificationRequest; providerId: string | null } | null {
  return core.native
    .transaction(() => {
      const due = core.db
        .select({ action: actions, evidence: observations.payload })
        .from(actions)
        .innerJoin(observations, notificationEvidence)
        .where(
          and(
            dispatchableNotifications(scope),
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
      // Pending sends can be dropped. Unknown sends still need reconciliation.
      while (
        row?.action.status === "pending" &&
        row.action.kind === "notify" &&
        row.evidence.kind === "result" &&
        hasConfiguredSuppression(knownIssues, row.evidence)
      ) {
        core.db
          .update(actions)
          .set({ status: "superseded", nextAttemptAt: null })
          .where(eq(actions.id, row.action.id))
          .run()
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
        if (delivery.notice.kind === "event") {
          // Event receipts already reconciled the pending action. Sample the branch for its label.
          const event = latestEvent(core, {
            genesis: delivery.genesis,
            ...delivery.notice,
          })
          if (!event) throw new Error("Missing transfer delivery evidence")
          delivery.notice.branch = event.branch
        } else if (delivery.notice.kind === "alert") {
          const correction = orphanCorrection(core, delivery)
          if (correction)
            delivery.notice.branch = {
              kind: "orphaned",
              replacement: correction.block,
            }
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
        const event = latestEvent(core, {
          genesis: request.genesis,
          ...request.notice,
        })
        if (!event) throw new Error("Missing transfer delivery evidence")
        syncEventDelivery(core, event, now)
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
