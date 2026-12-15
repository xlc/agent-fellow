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
import { isAcknowledged } from "./chat-commands.ts"
import { findKnownIssue } from "./known-issues.ts"
import type { ObservationCorrection } from "./observations.ts"

type Action = typeof actions.$inferSelect

function nextAlert(
  core: DatabaseConnection,
  scope: readonly string[],
  providerId: string,
  cutoff: number | null,
  repeat: boolean,
  knownEvidence: string,
): "initial" | "reminder" | null {
  const upperBound = JSON.stringify(scope)
  // Alert keys append a comma and the evidence ID. The closing bracket bounds
  // this scope so the deduplication index can skip unrelated incident history.
  // A formerly sent baseline must not use up the first alert for changed evidence.
  const history = core.native
    .query<
      {
        delivered: 0 | 1 | null
        busy: 0 | 1 | null
        lastFinishedAt: number | null
      },
      [string, string, string, string]
    >(
      `SELECT max(CASE WHEN o.orphaned=0 THEN a.status='done' END) AS delivered,
        max(a.status IN ('pending', 'running') OR a.next_attempt_at IS NOT NULL) AS busy,
        max(t.finished_at) AS lastFinishedAt
      FROM actions a
      JOIN observations o ON o.genesis=a.genesis AND o.id=a.evidence
      LEFT JOIN attempts t ON t.action_id=a.id
      WHERE a.dedup_key>=?1 AND a.dedup_key<?2 AND a.status!='superseded'
        AND a.notification_provider_id=?4
        AND NOT EXISTS (
          SELECT 1 FROM json_each(?3) known
          WHERE known.key=o.revision
            AND known.value=json_extract(o.payload,'$.outcome.fingerprint')
        )`,
    )
    .get(`${upperBound.slice(0, -1)},`, upperBound, knownEvidence, providerId)
  if (history?.delivered == null) return "initial"
  if (history.busy || cutoff === null || history.lastFinishedAt === null)
    return null
  if (history.lastFinishedAt > cutoff) return null
  if (repeat) return "reminder"
  return history.delivered ? null : "initial"
}

export function queueDelivery(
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
      incidentId: delivery.incidentId ?? null,
      genesis: delivery.genesis,
      kind:
        delivery.notice.kind === "alert" ||
        (delivery.notice.kind === "event" &&
          delivery.notice.change === "initial")
          ? "notify"
          : "correction",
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
  const issue = findKnownIssue(config.knownIssues, frame)
  if (issue && (issue.fingerprint !== undefined || isAcknowledged(core, issue)))
    return
  const source = config.chains.find((chain) => chain.genesis === frame.genesis)
  if (!source) throw new Error("Unconfigured observation source")
  const age = now - frame.observedAt
  const canRemind = canonical && age >= 0 && age <= config.freshnessMs
  const knownEvidence = JSON.stringify(
    Object.fromEntries(
      config.knownIssues.flatMap((issue) =>
        issue.genesis === frame.genesis &&
        issue.checkId === frame.checkId &&
        issue.status === status &&
        issue.fingerprint !== undefined
          ? [[issue.revision, issue.fingerprint]]
          : [],
      ),
    ),
  )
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
      const interval =
        action.repeat.kind === "interval"
          ? action.repeat.intervalMs
          : notification.retry.maxDelayMs
      const alert = nextAlert(
        core,
        scope,
        notification.providerId,
        canRemind ? frame.observedAt - interval : null,
        action.repeat.kind === "interval",
        knownEvidence,
      )
      if (!alert) continue
      const delivery: NotificationDelivery = {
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
): ObservationCorrection | null {
  if (delivery.notice.kind !== "alert" || !delivery.checkId) return null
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

export function queueAlertCorrection(
  core: DatabaseConnection,
  action: Action,
  request: NotificationRequest,
  result: NotificationResult | null,
  frame: ObservationCorrection,
  now: number,
) {
  if (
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
        originalReceipt:
          result?.status === "delivered" ? result.receipt : undefined,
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
  frame: ObservationCorrection,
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
        sql`(${attempts.status} = 'delivered' OR
            (${actions.status} = 'unknown' AND ${actions.nextAttemptAt} IS NULL
              AND json_extract(${attempts.request}, '$.operation') = 'reconcile'
              AND ${attempts.status} = 'unknown'))`,
      ),
    )
    .all()
  for (const row of delivered)
    queueAlertCorrection(
      core,
      row.action,
      notificationRequestSchema.parse(row.request),
      row.receipt === null ? null : notificationResultSchema.parse(row.receipt),
      frame,
      now,
    )
}
