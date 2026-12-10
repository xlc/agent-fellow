import { and, eq, sql } from "drizzle-orm"
import type { Notification } from "../config.ts"
import type { DatabaseConnection } from "../db/connection.ts"
import { actions, attempts, observations } from "../db/core-schema.ts"
import {
  type NotificationDelivery,
  type NotificationRequest,
  type NotificationResult,
  notificationDeliverySchema,
  notificationRequestSchema,
  notificationResultSchema,
} from "../notifications/protocol.ts"
import type { DurableFrame } from "./protocol.ts"

type Correction = Extract<DurableFrame, { kind: "correction" }>
type Action = typeof actions.$inferSelect
type Alert = Extract<NotificationDelivery["notice"], { kind: "alert" }>

function alertScope(
  incidentId: string,
  notificationId: string,
  destination: string,
  status: Alert["status"],
) {
  return ["alert", incidentId, notificationId, destination, status]
}

export function alertHistory(
  core: DatabaseConnection,
  incidentId: string,
  route: Notification,
  status: Alert["status"],
) {
  const key = alertScope(incidentId, route.id, route.destination, status)
  const prefix = JSON.stringify(key).slice(0, -1)
  // Alert keys append a comma and the evidence ID. The closing bracket bounds
  // this scope so the deduplication index can skip unrelated incident history.
  return core.native
    .query<
      {
        hasSurvivingAlert: 0 | 1 | null
        busy: 0 | 1 | null
        lastFinishedAt: number | null
      },
      [string, string]
    >(
      `SELECT max(o.orphaned=0) AS hasSurvivingAlert,
        max(a.status IN ('pending', 'running', 'unknown')) AS busy,
        max(t.finished_at) AS lastFinishedAt
      FROM actions a
      JOIN observations o ON o.genesis=a.genesis AND o.id=a.evidence
      LEFT JOIN attempts t ON t.action_id=a.id
        AND t.status IN ('delivered', 'retryable', 'permanent')
      WHERE a.dedup_key>=?1 AND a.dedup_key<?2`,
    )
    .get(`${prefix},`, `${prefix}]`)
}

export function queueDelivery(
  core: DatabaseConnection,
  delivery: NotificationDelivery,
  ruleId: string,
  evidence: string,
  now: number,
) {
  const { notice } = delivery
  const dedupKey =
    notice.kind === "alert"
      ? JSON.stringify([
          ...alertScope(
            delivery.incidentId,
            delivery.notificationId,
            delivery.destination,
            notice.status,
          ),
          evidence,
        ])
      : JSON.stringify(["correction", notice.originalDeliveryId])
  core.db
    .insert(actions)
    .values({
      id: delivery.deliveryId,
      dedupKey,
      incidentId: delivery.incidentId,
      ruleId,
      genesis: delivery.genesis,
      evidence,
      kind: notice.kind === "alert" ? "notify" : "correction",
      destination: delivery.destination,
      intent: delivery,
      status: "pending",
      nextAttemptAt: now,
    })
    .onConflictDoNothing({ target: actions.dedupKey })
    .run()
}

export function orphanCorrection(
  core: DatabaseConnection,
  delivery: NotificationDelivery,
): Correction | null {
  if (delivery.notice.kind !== "alert") return null
  const original = core.db
    .select({
      orphaned: observations.orphaned,
      sequence: observations.sequence,
    })
    .from(observations)
    .where(
      and(
        eq(observations.genesis, delivery.genesis),
        eq(observations.id, delivery.notice.resultId),
      ),
    )
    .get()
  if (!original) throw new Error("Missing alert evidence")
  if (!original.orphaned) return null
  const frame = core.db
    .select({ payload: observations.payload })
    .from(observations)
    .where(
      and(
        eq(observations.genesis, delivery.genesis),
        eq(observations.checkId, delivery.checkId),
        sql`${observations.sequence}>${original.sequence}`,
        sql`json_extract(${observations.payload},'$.orphanedResultId')=${delivery.notice.resultId}`,
      ),
    )
    .get()?.payload
  if (frame?.kind !== "correction") throw new Error("Missing fork correction")
  return frame
}

export function queueAcceptedCorrection(
  core: DatabaseConnection,
  action: Action,
  request: NotificationRequest,
  result: NotificationResult,
  frame: Correction,
  now: number,
) {
  if (
    result.status !== "delivered" ||
    request.notice.kind !== "alert" ||
    request.notice.branch.kind !== "provisional"
  )
    return
  const original = notificationDeliverySchema.parse(action.intent)
  queueDelivery(
    core,
    {
      ...original,
      deliveryId: crypto.randomUUID(),
      notice: {
        kind: "correction",
        originalDeliveryId: original.deliveryId,
        resultId: request.notice.resultId,
        block: request.notice.block,
        replacement: frame.block,
        originalReceipt: result.receipt,
      },
    },
    action.ruleId,
    frame.id,
    now,
  )
}

export function correctDeliveredAlerts(
  core: DatabaseConnection,
  frame: Correction,
  now: number,
) {
  const delivered = core.db
    .select({
      action: actions,
      request: attempts.request,
      receipt: attempts.receipt,
    })
    .from(actions)
    .innerJoin(attempts, eq(attempts.actionId, actions.id))
    .where(
      and(
        eq(actions.genesis, frame.genesis),
        eq(actions.evidence, frame.orphanedResultId),
        eq(actions.kind, "notify"),
        eq(attempts.status, "delivered"),
      ),
    )
    .all()
  for (const row of delivered)
    queueAcceptedCorrection(
      core,
      row.action,
      notificationRequestSchema.parse(row.request),
      notificationResultSchema.parse(row.receipt),
      frame,
      now,
    )
}
