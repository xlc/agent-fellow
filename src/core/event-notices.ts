import { eq } from "drizzle-orm"
import { detectorId, eventEvidence } from "../chain/event-evidence.ts"
import type { Config, Notification } from "../config.ts"
import type { DatabaseConnection } from "../db/connection.ts"
import { eventDeliveries } from "../db/core-repository.ts"
import { actions } from "../db/core-schema.ts"
import {
  type EventNotice,
  notificationDeliverySchema,
} from "../notifications/protocol.ts"
import type { Hex } from "../types.ts"
import { queueDelivery } from "./alerts.ts"
import type { ObservationEvent } from "./observations.ts"

type Route = Pick<Notification, "id" | "providerId" | "destination">
export type EventRoutes = {
  genesis: Hex
  routes: Partial<Record<ReturnType<typeof detectorId>, Route>>
}

export function eventRoutes(
  config: Config,
  chain: Config["chains"][number],
): EventRoutes {
  const route = (id?: string) =>
    config.notifications.find((entry) => entry.id === id)
  const routes: EventRoutes["routes"] = {}
  const transfer = route(chain.monitor?.largeTransfers?.notificationId)
  if (transfer) routes["large-transfer"] = transfer

  const balance = chain.monitor?.balanceOutliers
  const destination = route(balance?.notificationId)
  if (balance && destination) {
    const { model } = balance
    if ("minimumDecrease" in model) routes["balance-decrease"] = destination
    else {
      if (model.sizePercentile) routes["balance-change"] = destination
      if (model.burstPercentile) routes["balance-burst"] = destination
    }
  }
  return { genesis: chain.genesis, routes }
}

// Each receipt authorizes at most one delivery, including branch changes.
function eventAction(
  event: ObservationEvent,
  notificationProviderId: string | null,
  now: number,
) {
  return {
    dedupKey: JSON.stringify(["event", event.genesis, event.id]),
    ruleId: detectorId(event),
    evidence: event.id,
    nextAttemptAt: now,
    notificationProviderId,
  }
}

function eventNotice(
  event: ObservationEvent,
  change: EventNotice["change"],
  originalDeliveryId?: string,
): EventNotice {
  return {
    kind: "event",
    change,
    ...eventEvidence(event),
    originalDeliveryId,
  }
}

export function queueInitialEvent(
  core: DatabaseConnection,
  config: Config,
  event: ObservationEvent,
  now: number,
) {
  if (!event.live) return
  const chain = config.chains.find(({ genesis }) => genesis === event.genesis)
  if (!chain) return
  const detector = detectorId(event)
  const route = eventRoutes(config, chain).routes[detector]
  if (!route) return
  queueDelivery(
    core,
    {
      deliveryId: crypto.randomUUID(),
      notificationId: route.id,
      destination: route.destination,
      genesis: event.genesis,
      label: chain.label,
      notice: eventNotice(event, "initial"),
    },
    eventAction(event, route.providerId, now),
  )
}

/** Reconcile durable delivery intent to the occurrence's latest visible branch. */
export function syncEventDelivery(
  core: DatabaseConnection,
  event: ObservationEvent,
  now: number,
) {
  const history = eventDeliveries(core, event)
  const initial = history.find(({ kind }) => kind === "notify")
  if (!initial) return
  const last = history.find(
    ({ status, nextAttemptAt }) =>
      status === "done" || (status === "unknown" && nextAttemptAt === null),
  )
  const pending = history.find(({ status }) => status === "pending")
  const uncertain = history.some(
    ({ status, nextAttemptAt }) =>
      status === "running" || (status === "unknown" && nextAttemptAt !== null),
  )
  const lastNotice =
    last && notificationDeliverySchema.parse(last.intent).notice
  const lastOrphaned =
    lastNotice?.kind === "event" && lastNotice.change === "orphaned"
  let desired: EventNotice["change"] | undefined
  if (!uncertain) {
    if (event.branch === "orphaned") {
      if (last && !lastOrphaned) desired = "orphaned"
    } else if (lastOrphaned) desired = "reinstated"
    else if (!last) desired = "initial"
  }

  // The receipt and attempt transactions keep at most one pending action per occurrence.
  if (pending) {
    const notice = notificationDeliverySchema.parse(pending.intent).notice
    if (notice.kind === "event" && notice.change === desired) return
    core.db
      .update(actions)
      .set({ status: "superseded", nextAttemptAt: null })
      .where(eq(actions.id, pending.id))
      .run()
  }
  if (!desired) return
  if (desired === "initial") {
    if (initial.status === "superseded")
      core.db
        .update(actions)
        .set({ status: "pending", nextAttemptAt: now })
        .where(eq(actions.id, initial.id))
        .run()
    return
  }
  const delivery = notificationDeliverySchema.parse(initial.intent)
  queueDelivery(
    core,
    {
      ...delivery,
      deliveryId: crypto.randomUUID(),
      notice: eventNotice(event, desired, initial.id),
    },
    eventAction(event, initial.notificationProviderId, now),
  )
}
