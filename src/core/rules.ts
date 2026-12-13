import type { Config } from "../config.ts"
import type { DatabaseConnection } from "../db/connection.ts"
import { recordFrame } from "../db/core-repository.ts"
import { correctDeliveredAlerts, enqueueAlerts } from "./alerts.ts"
import { queueInitialEvent, syncEventDelivery } from "./event-notices.ts"
import { updatePausePlans } from "./pause-plans.ts"
import type { DurableFrame } from "./protocol.ts"

/** Commit incident and owner-configured action effects before the monitor receives its ACK. */
export function handleResult(
  core: DatabaseConnection,
  config: Config,
  frame: DurableFrame,
  now = Date.now(),
) {
  return recordFrame(core, frame, {
    apply(observation, firstEvent) {
      if (observation.payload.kind === "event") {
        if (firstEvent)
          queueInitialEvent(core, config, observation.payload, now)
        else syncEventDelivery(core, observation.payload, now)
        return
      }
      updatePausePlans(core, config, observation)
      if (observation.payload.kind === "correction")
        correctDeliveredAlerts(core, observation.payload, now)
      else enqueueAlerts(core, config, observation, now)
    },
    receivedAt: now,
  })
}
