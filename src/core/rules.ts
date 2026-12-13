import type { Config } from "../config.ts"
import type { DatabaseConnection } from "../db/connection.ts"
import { type Observation, recordFrame } from "../db/core-repository.ts"
import { correctDeliveredAlerts, enqueueAlerts } from "./alerts.ts"
import { updatePausePlans } from "./pause-plans.ts"
import type { DurableFrame } from "./protocol.ts"

export function applyObservationRules(
  core: DatabaseConnection,
  config: Config,
  observation: Observation,
  now: number,
  canonical = true,
): undefined {
  if (observation.scriptState === null)
    updatePausePlans(core, config, observation)
  if (observation.payload.kind === "correction")
    correctDeliveredAlerts(core, observation.payload, now)
  else enqueueAlerts(core, config, observation, now, canonical)
}

/** Commit incident and owner-configured action effects before the monitor receives its ACK. */
export function handleResult(
  core: DatabaseConnection,
  config: Config,
  frame: DurableFrame,
  now = Date.now(),
) {
  return recordFrame(core, frame, {
    apply: (observation) =>
      applyObservationRules(core, config, observation, now),
    receivedAt: now,
  })
}
