import type { Config } from "../config.ts"
import type { DatabaseConnection } from "../db/connection.ts"
import { type Observation, recordFrame } from "../db/core-repository.ts"
import type { NotificationDelivery } from "../notifications/protocol.ts"
import {
  alertHistory,
  correctDeliveredAlerts,
  queueDelivery,
} from "./alerts.ts"
import { updatePausePlans } from "./pause-plans.ts"
import type { DurableFrame } from "./protocol.ts"

export function enqueueAlerts(
  core: DatabaseConnection,
  config: Config,
  observation: Observation,
  now: number,
  canonical: boolean,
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
      const history = alertHistory(core, incidentId, notification, status)
      const isRepeated = history?.hasSurvivingAlert === 1
      if (isRepeated) {
        if (!canonical || action.repeat.kind === "once" || history.busy)
          continue
        if (history.lastFinishedAt === null) continue
        const age = now - frame.observedAt
        const elapsed = frame.observedAt - history.lastFinishedAt
        if (age < 0 || age > config.freshnessMs) continue
        if (elapsed < action.repeat.intervalMs) continue
      }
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
          isRepeated,
          message,
          branch: { kind: "provisional" },
        },
      }
      queueDelivery(core, delivery, rule.id, frame.id, now)
    }
  }
}

/** Commit incident and owner-configured action effects before the monitor receives its ACK. */
export function handleResult(
  core: DatabaseConnection,
  config: Config,
  frame: DurableFrame,
  now = Date.now(),
  scriptState: "settled" | null = null,
) {
  return recordFrame(core, frame, {
    apply(observation) {
      updatePausePlans(core, config, observation)
      if (frame.kind === "correction") correctDeliveredAlerts(core, frame, now)
      else enqueueAlerts(core, config, observation, now, true)
    },
    receivedAt: now,
    scriptState,
  })
}
