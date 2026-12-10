import type { Config } from "../config.ts"
import type { DatabaseConnection } from "../db/connection.ts"
import { recordFrame } from "../db/core-repository.ts"
import { correctDeliveredAlerts, enqueueAlerts } from "./alerts.ts"
import { updatePausePlans } from "./pause-plans.ts"
import type { DurableFrame } from "./protocol.ts"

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
      else enqueueAlerts(core, config, observation, now)
    },
    receivedAt: now,
    scriptState,
  })
}
