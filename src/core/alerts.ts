import { and, eq, sql } from "drizzle-orm"
import type { Config } from "../config.ts"
import type { DatabaseConnection } from "../db/connection.ts"
import type { Observation } from "../db/core-repository.ts"
import { actions, attempts, observations } from "../db/core-schema.ts"
import {
  type NotificationDelivery,
  type NotificationRequest,
  type NotificationResult,
  notificationDeliverySchema,
  notificationRequestSchema,
  notificationResultSchema,
} from "../notifications/protocol.ts"
import { isAcknowledged, matchingIssue } from "./chat-commands.ts"
import type { DurableFrame } from "./protocol.ts"

type Correction = Extract<DurableFrame, { kind: "correction" }>
type Action = typeof actions.$inferSelect

function nextAlert(
  core: DatabaseConnection,
  scope: readonly string[],
  reminderCutoff: number | null,
): "initial" | "reminder" | null {
  const upperBound = JSON.stringify(scope)
  // Alert keys append a comma and the evidence ID. The closing bracket bounds
  // this scope so the deduplication index can skip unrelated incident history.
  const history = core.native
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
    .get(`${upperBound.slice(0, -1)},`, upperBound)
  if (!history?.hasSurvivingAlert) return "initial"
  if (
    reminderCutoff === null ||
    history.busy ||
    history.lastFinishedAt === null
  )
    return null
  return history.lastFinishedAt <= reminderCutoff ? "reminder" : null
}

function queueDelivery(
  core: DatabaseConnection,
  delivery: NotificationDelivery,
  action: Pick<
    Action,
    | "dedupKey"
    | "ruleId"
    | "evidence"
    | "nextAttemptAt"
    | "notificationProviderId"
  >,
) {
  core.db
    .insert(actions)
    .values({
      ...action,
      id: delivery.deliveryId,
      incidentId: delivery.incidentId,
      genesis: delivery.genesis,
      kind: delivery.notice.kind === "alert" ? "notify" : "correction",
      destination: delivery.destination,
      intent: delivery,
      status: "pending",
    })
    .onConflictDoNothing({ target: actions.dedupKey })
    .run()
}

export function enqueueAlerts(
  core: DatabaseConnection,
  config: Config,
  observation: Observation,
  now: number,
  canonical = true,
) {
  const { payload: frame, incidentId } = observation
  if (
    !incidentId ||
    frame.kind !== "result" ||
    frame.outcome.kind !== "evaluated"
  )
    return
  const { status, message } = frame.outcome
  if (status === "ok") return
  const issue = matchingIssue(config, frame)
  if (issue && isAcknowledged(core, issue)) return
  const source = config.chains.find((chain) => chain.genesis === frame.genesis)
  if (!source) throw new Error("Unconfigured observation source")
  const age = now - frame.observedAt
  const canRemind = canonical && age >= 0 && age <= config.freshnessMs
  for (const rule of config.rules) {
    if (
      rule.sourceGenesis !== frame.genesis ||
      rule.checkId !== frame.checkId ||
      rule.status !== status
    )
      continue
    for (const action of rule.actions) {
      if (action.kind !== "notify") continue
      const notification = config.notifications.find(
        (item) => item.id === action.notificationId,
      )
      if (!notification) throw new Error("Unknown notification route")
      const scope = [
        "alert",
        incidentId,
        notification.id,
        notification.destination,
        status,
      ]
      const reminderCutoff =
        canRemind && action.repeat.kind === "interval"
          ? frame.observedAt - action.repeat.intervalMs
          : null
      const alert = nextAlert(core, scope, reminderCutoff)
      if (!alert) continue
      const delivery: NotificationDelivery = {
        version: 1,
        deliveryId: crypto.randomUUID(),
        notificationId: notification.id,
        destination: notification.destination,
        genesis: frame.genesis,
        label: source.label,
        checkId: frame.checkId,
        revision: frame.revision,
        incidentId,
        notice: {
          kind: "alert",
          resultId: frame.id,
          block: frame.block,
          status,
          isRepeated: alert === "reminder",
          message,
          branch: { kind: "provisional" },
        },
      }
      queueDelivery(core, delivery, {
        dedupKey: JSON.stringify([...scope, frame.id]),
        ruleId: rule.id,
        evidence: frame.id,
        nextAttemptAt: now,
        notificationProviderId: notification.providerId,
      })
    }
  }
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
    {
      dedupKey: JSON.stringify(["correction", original.deliveryId]),
      ruleId: action.ruleId,
      evidence: frame.id,
      nextAttemptAt: now,
      notificationProviderId: action.notificationProviderId,
    },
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
