import type { Config } from "../config.ts"
import type { DatabaseConnection } from "../db/connection.ts"
import { type Observation, recordFrame } from "../db/core-repository.ts"
import { actions } from "../db/core-schema.ts"
import type { NotificationDelivery } from "../notifications/protocol.ts"
import type { DurableFrame } from "./protocol.ts"

function hasSurvivingAlert(
  core: DatabaseConnection,
  incidentId: string,
  route: Config["notifications"][number],
) {
  return (
    core.native
      .query<{ id: string }, [string, string, string]>(
        `SELECT a.id FROM actions a
     JOIN observations o ON o.genesis=a.genesis AND o.id=a.evidence
     WHERE a.kind='notify' AND a.incident_id=?1 AND a.destination=?2
       AND json_extract(a.intent,'$.notificationId')=?3 AND o.orphaned=0
     LIMIT 1`,
      )
      .get(incidentId, route.destination, route.id) !== null
  )
}

function enqueueAlerts(
  core: DatabaseConnection,
  config: Config,
  observation: Observation,
  now: number,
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
  const source = config.chains.find((chain) => chain.genesis === frame.genesis)
  if (!source) throw new Error("Unconfigured observation source")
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
      if (hasSurvivingAlert(core, incidentId, notification)) continue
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
          message,
          branch: { kind: "provisional" },
        },
      }
      core.db
        .insert(actions)
        .values({
          id: delivery.deliveryId,
          dedupKey: JSON.stringify([
            "alert",
            incidentId,
            notification.id,
            notification.destination,
            frame.id,
          ]),
          incidentId,
          ruleId: rule.id,
          genesis: frame.genesis,
          evidence: frame.id,
          kind: "notify",
          destination: notification.destination,
          intent: delivery,
          status: "pending",
          nextAttemptAt: now,
        })
        .run()
    }
  }
}

/** Commit incident and owner-configured action effects before the monitor receives its ACK. */
export function handleResult(
  core: DatabaseConnection,
  config: Config,
  frame: DurableFrame,
  now = Date.now(),
) {
  return recordFrame(
    core,
    frame,
    (observation) => {
      enqueueAlerts(core, config, observation, now)
    },
    now,
  )
}
