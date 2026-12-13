import { and, eq, sql } from "drizzle-orm"
import type { Config } from "../config.ts"
import type { DatabaseConnection } from "../db/connection.ts"
import { latestEvent } from "../db/core-repository.ts"
import { actions } from "../db/core-schema.ts"
import {
  type EventNotice,
  notificationDeliverySchema,
} from "../notifications/protocol.ts"
import { queueDelivery } from "./alerts.ts"
import type { ObservationEvent } from "./observations.ts"

export function eventRoute(config: Config) {
  const chain = config.chains.find(({ monitor }) => monitor?.largeTransfers)
  const id = chain?.monitor?.largeTransfers?.notificationId
  const route = config.notifications.find((entry) => entry.id === id)
  return chain && route ? { chain, route } : undefined
}

function scope(event: ObservationEvent) {
  return ["event", event.genesis, event.source.hash, event.transfer.index]
}

export function eventNotice(
  event: ObservationEvent,
  change: EventNotice["change"],
  originalDeliveryId?: string,
): EventNotice {
  const { source, transfer, minimum, branch } = event
  return {
    kind: "event",
    change,
    source,
    transfer,
    minimum,
    branch,
    originalDeliveryId,
  }
}

export function queueInitialEvent(
  core: DatabaseConnection,
  config: Config,
  event: ObservationEvent,
  now: number,
) {
  const target = eventRoute(config)
  if (!target || !event.live || target.chain.genesis !== event.genesis) return
  const { chain, route } = target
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
    {
      dedupKey: JSON.stringify([
        ...scope(event),
        route.providerId,
        route.destination,
        "initial",
      ]),
      ruleId: "large-transfer",
      evidence: event.id,
      nextAttemptAt: now,
      notificationProviderId: route.providerId,
    },
  )
}

/** Reconcile durable delivery intent to the occurrence's latest visible branch. */
export function syncEventDelivery(
  core: DatabaseConnection,
  evidence: ObservationEvent,
  now: number,
) {
  const event = latestEvent(core, evidence)
  if (!event) throw new Error("Missing transfer evidence")
  const base = scope(event)
  const prefix = JSON.stringify(base).slice(0, -1)
  const history = core.db
    .select()
    .from(actions)
    .where(
      and(
        eq(actions.genesis, event.genesis),
        sql`${actions.dedupKey} >= ${`${prefix},`} AND ${actions.dedupKey} < ${`${prefix}-`}`,
      ),
    )
    .orderBy(sql`rowid DESC`)
    .all()
  const initial = history.find(({ kind }) => kind === "notify")
  if (!initial) return event
  const last = history.find(({ status }) => status === "done")
  const uncertain = history.some(
    ({ status }) => status === "running" || status === "unknown",
  )
  const lastNotice =
    last && notificationDeliverySchema.parse(last.intent).notice
  const lastOrphaned =
    lastNotice?.kind === "event" && lastNotice.change === "orphaned"
  const desired: EventNotice["change"] | undefined =
    event.branch === "orphaned"
      ? last && !lastOrphaned
        ? "orphaned"
        : undefined
      : lastOrphaned
        ? "reinstated"
        : !last
          ? "initial"
          : undefined
  let queued = false
  for (const row of history) {
    if (row.status !== "pending") continue
    const notice = notificationDeliverySchema.parse(row.intent).notice
    if (
      !queued &&
      !uncertain &&
      notice.kind === "event" &&
      notice.change === desired
    ) {
      queued = true
    } else
      core.db
        .update(actions)
        .set({ status: "superseded", nextAttemptAt: null })
        .where(eq(actions.id, row.id))
        .run()
  }
  if (queued || uncertain || !desired) return event
  if (desired === "initial") {
    if (initial.status === "superseded")
      core.db
        .update(actions)
        .set({ status: "pending", nextAttemptAt: now })
        .where(eq(actions.id, initial.id))
        .run()
    return event
  }
  const delivery = notificationDeliverySchema.parse(initial.intent)
  queueDelivery(
    core,
    {
      ...delivery,
      deliveryId: crypto.randomUUID(),
      notice: eventNotice(event, desired, initial.id),
    },
    {
      dedupKey: JSON.stringify([
        ...base,
        initial.notificationProviderId,
        initial.destination,
        event.id,
      ]),
      ruleId: initial.ruleId,
      evidence: event.id,
      nextAttemptAt: now,
      notificationProviderId: initial.notificationProviderId,
    },
  )
  return event
}
