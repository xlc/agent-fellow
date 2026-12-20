import { and, eq, isNotNull, notInArray, or, sql } from "drizzle-orm"
import type { KnownIssue, Notification } from "../config.ts"
import type { DatabaseConnection } from "../db/connection.ts"
import { latestEvent, type Observation } from "../db/core-repository.ts"
import { actions, attempts, observations } from "../db/core-schema.ts"
import {
  type EventNotice,
  type NotificationRequest,
  type NotificationResult,
  notificationDeliverySchema,
  notificationRequestSchema,
  reconcileRequest,
} from "../notifications/protocol.ts"
import type { Hex } from "../types.ts"
import {
  mayBeVisible,
  orphanCorrection,
  queueAlertCorrection,
} from "./alerts.ts"
import { type EventRoutes, syncEventDelivery } from "./event-notices.ts"
import { hasConfiguredSuppression } from "./known-issues.ts"

const notificationEvidence = and(
  eq(observations.genesis, actions.genesis),
  eq(observations.id, actions.evidence),
)
const evidenceBranch = {
  orphaned: observations.orphaned,
  sequence: observations.sequence,
}

type Action = typeof actions.$inferSelect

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
  const eventSendAllowed = or(
    ...eventDelivery.map(({ genesis, routes }) => {
      const destinations = Object.entries(routes).map(([detector, route]) =>
        and(
          eq(actions.ruleId, detector),
          eq(actions.notificationProviderId, route.providerId),
          eq(actions.destination, route.destination),
          sql`json_extract(${actions.intent},'$.notificationId')=${route.id}`,
        ),
      )
      return and(eq(actions.genesis, genesis), or(correction, ...destinations))
    }),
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

function deliveryEvent(
  core: DatabaseConnection,
  genesis: Hex,
  notice: EventNotice,
) {
  const event = latestEvent(core, { genesis, ...notice })
  if (!event) throw new Error("Missing event delivery evidence")
  return event
}

function prepareRequest(
  core: DatabaseConnection,
  action: Action,
  evidence: Pick<Observation, "orphaned" | "sequence">,
  attemptId: string,
): NotificationRequest {
  if (action.status === "unknown") {
    const prior = core.db
      .select({ request: attempts.request })
      .from(attempts)
      .where(
        and(eq(attempts.actionId, action.id), eq(attempts.status, "unknown")),
      )
      .orderBy(sql`rowid DESC`)
      .limit(1)
      .get()
    const original = notificationRequestSchema.parse(prior?.request)
    if (original.operation !== "send")
      throw new Error("Expected an uncertain send")
    return reconcileRequest(original, attemptId)
  }

  const delivery = notificationDeliverySchema.parse(action.intent)
  const { notice, genesis } = delivery
  if (notice.kind === "event") {
    notice.branch = deliveryEvent(core, genesis, notice).branch
  } else if (notice.kind === "alert") {
    const correction = orphanCorrection(core, delivery, evidence)
    if (correction)
      notice.branch = { kind: "orphaned", replacement: correction.block }
  }
  return { ...delivery, attemptId, operation: "send" }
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
        .select({
          action: actions,
          branch: evidenceBranch,
          evidence: observations.payload,
        })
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
      const request = prepareRequest(core, action, row.branch, attemptId)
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

function deliveryState(
  core: DatabaseConnection,
  request: NotificationRequest,
  result: NotificationResult | null,
  retry: Notification["retry"] | undefined,
  now: number,
): Pick<Action, "status" | "nextAttemptAt"> {
  if (result?.status === "delivered")
    return { status: "done", nextAttemptAt: null }
  if (!result || result.status === "unknown")
    return {
      status: "unknown",
      nextAttemptAt: request.operation === "send" ? now : null,
    }
  const failed = { status: "failed", nextAttemptAt: null } as const
  if (result.status !== "retryable" || !retry) return failed

  // Reconciliation attempts do not consume the send budget.
  const sends = core.native
    .query<{ count: number }, [string]>(
      `SELECT count(*) AS count FROM attempts
       WHERE action_id=? AND json_extract(request,'$.operation')='send'`,
    )
    .get(request.deliveryId)?.count
  if (!sends || sends > retry.attempts) return failed
  const delay = Math.min(
    retry.maxDelayMs,
    retry.initialDelayMs * 2 ** (sends - 1),
  )
  return {
    status: "pending",
    nextAttemptAt: Math.min(
      Number.MAX_SAFE_INTEGER,
      now + Math.max(delay, result.retryAfterMs ?? 0),
    ),
  }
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
      const row = core.db
        .select({
          action: actions,
          branch: evidenceBranch,
          request: attempts.request,
        })
        .from(attempts)
        .innerJoin(actions, eq(actions.id, attempts.actionId))
        .innerJoin(observations, notificationEvidence)
        .where(and(eq(attempts.id, attemptId), eq(attempts.status, "running")))
        .get()
      if (!row) return false
      const { action } = row
      if (action.kind === "pause")
        throw new Error("Expected a notification action")
      const request = notificationRequestSchema.parse(row.request)
      core.db
        .update(attempts)
        .set({
          status: result?.status ?? "unknown",
          finishedAt: now,
          receipt: result,
        })
        .where(eq(attempts.id, attemptId))
        .run()
      const state = deliveryState(core, request, result, retry, now)
      core.db.update(actions).set(state).where(eq(actions.id, action.id)).run()
      if (request.notice.kind === "event")
        syncEventDelivery(
          core,
          deliveryEvent(core, request.genesis, request.notice),
          now,
        )
      else if (mayBeVisible(state)) {
        const correction = orphanCorrection(core, request, row.branch)
        if (correction)
          queueAlertCorrection(core, action, request, result, correction, now)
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
