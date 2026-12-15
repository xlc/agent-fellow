import { fileURLToPath } from "node:url"
import { isDeepStrictEqual } from "node:util"
import { and, desc, eq, inArray, type SQL, sql } from "drizzle-orm"
import {
  detectorId,
  type EventOccurrence,
  eventEvidence,
  matchedEvent,
  occurrenceKey,
} from "../chain/event-evidence.ts"
import { applyIncident } from "../core/incidents.ts"
import {
  monitorPayload,
  type ObservationEvent,
  type ObservationInput,
  type ObservationResult,
} from "../core/observations.ts"
import type { DurableFrame, ReadyCheckpoint } from "../core/protocol.ts"
import type { Hex } from "../types.ts"
import { type DatabaseConnection, openDatabase } from "./connection.ts"
import { actions, monitorFinality, observations } from "./core-schema.ts"
import type { MonitorPosition } from "./state-types.ts"

const migrationsFolder = fileURLToPath(
  new URL("../../drizzle/core/", import.meta.url),
)
const coreTables = ["observations", "incidents", "actions", "attempts"]

export function openCoreDatabase(path: string) {
  return openDatabase(path, migrationsFolder, (_native, tables) => {
    if (!coreTables.every((name) => tables.has(name)))
      throw new Error("Existing database is not a migrated core database")
  })
}

export type Observation = typeof observations.$inferSelect

export function latestMonitorReceipt(
  core: DatabaseConnection,
  genesis: Hex,
): MonitorPosition | undefined {
  const receipt = core.native
    .query<
      { sequence: number; hash: Hex; number: number },
      [Hex]
    >(`SELECT sequence, block_hash AS hash, block_number AS number FROM observations
      WHERE genesis=? AND script_state IS NULL ORDER BY sequence DESC LIMIT 1`)
    .get(genesis)
  if (!receipt) return
  const { sequence, hash, number } = receipt
  return { sequence, block: { hash, number } }
}

export function recordMonitorFinality(
  core: DatabaseConnection,
  genesis: Hex,
  { sequence, finalized: { hash, number } }: ReadyCheckpoint,
) {
  const previous = core.db
    .select()
    .from(monitorFinality)
    .where(eq(monitorFinality.genesis, genesis))
    .get()
  if (previous) {
    if (
      sequence < previous.sequence ||
      number < previous.number ||
      (number === previous.number && hash !== previous.hash)
    )
      throw new Error("Monitor finality regressed")
    if (sequence === previous.sequence && number === previous.number) return
  }
  core.db
    .insert(monitorFinality)
    .values({ genesis, sequence, hash, number })
    .onConflictDoUpdate({
      target: monitorFinality.genesis,
      set: { sequence, hash, number },
    })
    .run()
}

export function latestCheckResult(
  core: DatabaseConnection,
  { genesis, checkId }: Pick<ObservationResult, "genesis" | "checkId">,
  filter: SQL | undefined,
) {
  const frame = core.db
    .select({ payload: observations.payload })
    .from(observations)
    .where(
      and(
        eq(observations.genesis, genesis),
        eq(observations.checkId, checkId),
        eq(observations.orphaned, false),
        sql`json_extract(${observations.payload},'$.kind')='result'`,
        filter,
      ),
    )
    .orderBy(desc(observations.sequence))
    .limit(1)
    .get()?.payload
  return frame?.kind === "result" ? frame : undefined
}

function sameOccurrence(event: EventOccurrence) {
  return and(
    eq(observations.genesis, event.genesis),
    sql`json_extract(${observations.payload},'$.kind')='event'`,
    sql`json_extract(${observations.payload},'$.source.hash')=${event.source.hash}`,
    sql`coalesce(json_extract(${observations.payload},'$.outlier.kind'),'large-transfer')=${detectorId(event)}`,
    sql`coalesce(json_extract(${observations.payload},'$.transfer.index'),json_extract(${observations.payload},'$.outlier.account'),-1)=${occurrenceKey(event) ?? -1}`,
  )
}

export function eventDeliveries(
  core: DatabaseConnection,
  event: EventOccurrence,
) {
  // Resolve the small set of receipt IDs before looking up actions by evidence.
  const receipts = core.db
    .select({ id: observations.id })
    .from(observations)
    .where(sameOccurrence(event))
  return core.db
    .select()
    .from(actions)
    .where(
      and(
        eq(actions.genesis, event.genesis),
        inArray(actions.evidence, receipts),
      ),
    )
    .orderBy(sql`rowid DESC`)
    .all()
}

export function latestEvent(core: DatabaseConnection, event: EventOccurrence) {
  const payload = core.db
    .select({ payload: observations.payload })
    .from(observations)
    .where(sameOccurrence(event))
    .orderBy(desc(observations.sequence))
    .limit(1)
    .get()?.payload
  return payload?.kind === "event" ? payload : undefined
}

function validEventUpdate(
  event: ObservationEvent,
  previous?: ObservationEvent,
) {
  if (!previous) {
    if (event.branch === "orphaned") return false
    if (event.live && !isDeepStrictEqual(event.block, event.source))
      return false
    return matchedEvent(event)
  }
  if (previous.sequence >= event.sequence || previous.live !== event.live)
    return false
  if (previous.branch === "finalized" || previous.branch === event.branch)
    return false
  // Branch is the only part of the evidence that can change on a fork.
  return isDeepStrictEqual(eventEvidence(previous), {
    ...eventEvidence(event),
    branch: previous.branch,
  })
}

type ReceiptOptions = {
  apply?: (observation: Observation, firstEvent?: boolean) => undefined
  receivedAt?: number
}

/** The caller's incident and rule effects share this synchronous receipt transaction. */
export function recordFrame(
  core: DatabaseConnection,
  frame: DurableFrame,
  options?: ReceiptOptions,
) {
  return recordObservation(
    core,
    { source: "monitor", payload: monitorPayload(frame) },
    options,
  )
}

export function recordObservation(
  core: DatabaseConnection,
  { source, payload: frame }: ObservationInput,
  { apply, receivedAt = Date.now() }: ReceiptOptions = {},
): boolean {
  const scriptState =
    source === "monitor"
      ? null
      : frame.kind === "result"
        ? "pending"
        : "settled"
  const identity = (id: string) =>
    and(eq(observations.genesis, frame.genesis), eq(observations.id, id))
  return core.native
    .transaction(() => {
      const known = core.db
        .select({
          payload: observations.payload,
          scriptState: observations.scriptState,
        })
        .from(observations)
        .where(identity(frame.id))
        .get()
      if (known) {
        if (
          (known.scriptState === null) !== (scriptState === null) ||
          !isDeepStrictEqual(known.payload, frame)
        )
          throw new Error("Conflicting monitor receipt ID")
        return false
      }
      if (frame.kind === "event") {
        const position = latestMonitorReceipt(core, frame.genesis)
        if (
          position &&
          (position.sequence > frame.sequence ||
            (position.sequence === frame.sequence &&
              !isDeepStrictEqual(position.block, frame.block)))
        )
          throw new Error("Conflicting event checkpoint")
        const previous = latestEvent(core, frame)
        if (!validEventUpdate(frame, previous))
          throw new Error("Invalid event branch update")
        const observation: Observation = {
          genesis: frame.genesis,
          id: frame.id,
          sequence: frame.sequence,
          blockHash: frame.block.hash,
          blockNumber: frame.block.number,
          checkId: null,
          revision: null,
          scriptState: null,
          observedAt: receivedAt,
          payload: frame,
          orphaned: frame.branch === "orphaned",
          incidentId: null,
        }
        core.db.insert(observations).values(observation).run()
        apply?.(observation, !previous)
        return true
      }
      let corrected: Observation | null = null
      if (frame.kind === "correction") {
        const source = core.db
          .select()
          .from(observations)
          .where(identity(frame.orphanedResultId))
          .get()
        if (
          source?.payload.kind !== "result" ||
          source.orphaned ||
          (source.scriptState === null) !== (scriptState === null) ||
          source.sequence >= frame.sequence
        )
          throw new Error("Invalid correction source")
        corrected = source
        core.db
          .update(observations)
          .set({ orphaned: true })
          .where(identity(source.id))
          .run()
      }
      const checkId =
        frame.kind === "result" ? frame.checkId : corrected?.checkId
      if (!checkId) throw new Error("Monitor receipt has no check")
      const latest = core.db
        .select({
          sequence: observations.sequence,
          hash: observations.blockHash,
          number: observations.blockNumber,
          kind: sql<string>`json_extract(${observations.payload}, '$.kind')`,
        })
        .from(observations)
        .where(
          and(
            eq(observations.genesis, frame.genesis),
            eq(observations.checkId, checkId),
          ),
        )
        .orderBy(desc(observations.sequence), sql`rowid DESC`)
        .limit(1)
        .get()
      if (latest && frame.sequence < latest.sequence)
        throw new Error("Out-of-order monitor receipt")
      if (
        latest?.sequence === frame.sequence &&
        (latest.kind === "result" ||
          frame.block.hash !== latest.hash ||
          frame.block.number !== latest.number)
      )
        throw new Error("Conflicting monitor checkpoint")
      const observation: Observation = {
        genesis: frame.genesis,
        id: frame.id,
        sequence: frame.sequence,
        blockHash: frame.block.hash,
        blockNumber: frame.block.number,
        checkId,
        revision:
          frame.kind === "result"
            ? frame.revision
            : (corrected?.revision ?? null),
        scriptState,
        observedAt: frame.kind === "result" ? frame.observedAt : receivedAt,
        payload: frame,
        orphaned: false,
        incidentId: corrected?.incidentId ?? null,
      }
      core.db.insert(observations).values(observation).run()
      if (scriptState !== "pending") {
        const incidentId = applyIncident(core, frame, corrected)
        apply?.({ ...observation, incidentId })
      }
      return true
    })
    .immediate()
}
