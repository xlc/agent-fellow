import { sql } from "drizzle-orm"
import {
  type AnySQLiteColumn,
  check,
  foreignKey,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core"
import type { ObservationPayload } from "../core/observations.ts"
import type { Hex, JsonValue } from "../types.ts"

export const monitorFinality = sqliteTable("monitor_finality", {
  genesis: text().$type<Hex>().primaryKey().notNull(),
  sequence: integer().notNull(),
  hash: text().$type<Hex>().notNull(),
  number: integer().notNull(),
})

export const observations = sqliteTable(
  "observations",
  {
    genesis: text().$type<Hex>().notNull(),
    id: text().notNull(),
    sequence: integer().notNull(),
    blockHash: text("block_hash").$type<Hex>().notNull(),
    blockNumber: integer("block_number").notNull(),
    checkId: text("check_id"),
    revision: text(),
    scriptState: text("script_state", {
      enum: ["pending", "recheck", "provisional", "settled"],
    }),
    observedAt: integer("observed_at").notNull(),
    payload: text({ mode: "json" }).$type<ObservationPayload>().notNull(),
    orphaned: integer({ mode: "boolean" }).notNull().default(false),
    incidentId: text("incident_id").references(
      (): AnySQLiteColumn => incidents.id,
    ),
  },
  (t) => [
    primaryKey({ columns: [t.genesis, t.id] }),
    index("observations_check_sequence").on(t.genesis, t.checkId, t.sequence),
    index("observations_monitor_sequence")
      .on(t.genesis, t.sequence)
      .where(sql`${t.scriptState} IS NULL`),
    index("observations_event_sequence")
      .on(
        t.genesis,
        sql`json_extract(${t.payload},'$.source.hash')`,
        sql`coalesce(json_extract(${t.payload},'$.outlier.kind'),'large-transfer')`,
        sql`coalesce(json_extract(${t.payload},'$.transfer.index'),json_extract(${t.payload},'$.outlier.transfer.index'),-1)`,
        t.sequence,
      )
      .where(sql`json_extract(${t.payload},'$.kind')='event'`),
    index("observations_check_pass")
      .on(t.genesis, t.checkId, t.sequence)
      .where(sql`orphaned=0 AND script_state IS NOT 'pending'
        AND json_extract(payload,'$.outcome.status')='ok'`),
    index("observations_script_branch")
      .on(t.genesis, t.scriptState, t.blockNumber)
      .where(sql`${t.scriptState} IN ('pending','recheck','provisional')`),
    index("observations_block").on(t.genesis, t.blockHash),
  ],
)

export const incidents = sqliteTable(
  "incidents",
  {
    id: text().primaryKey().notNull(),
    genesis: text().$type<Hex>().notNull(),
    checkId: text("check_id").notNull(),
    opening: text().notNull(),
    resolution: text(),
    status: text({ enum: ["open", "resolved", "orphaned"] }).notNull(),
  },
  (t) => [
    foreignKey({
      columns: [t.genesis, t.opening],
      foreignColumns: [observations.genesis, observations.id],
    }),
    foreignKey({
      columns: [t.genesis, t.resolution],
      foreignColumns: [observations.genesis, observations.id],
    }),
    uniqueIndex("incidents_open_check")
      .on(t.genesis, t.checkId)
      .where(sql`${t.status} = 'open'`),
  ],
)

export const actions = sqliteTable(
  "actions",
  {
    id: text().primaryKey().notNull(),
    dedupKey: text("dedup_key").notNull(),
    incidentId: text("incident_id").references(() => incidents.id),
    ruleId: text("rule_id").notNull(),
    genesis: text().$type<Hex>().notNull(),
    evidence: text().notNull(),
    kind: text({ enum: ["notify", "correction", "pause"] }).notNull(),
    notificationProviderId: text("notification_provider_id"),
    destination: text().notNull(),
    intent: text({ mode: "json" }).$type<JsonValue>().notNull(),
    status: text({
      enum: [
        "pending",
        "running",
        "done",
        "failed",
        "unknown",
        "superseded",
        "dry-run",
        "blocked",
      ],
    }).notNull(),
    nextAttemptAt: integer("next_attempt_at"),
    referendumIndex: integer("referendum_index"),
    governanceDecision: text("governance_decision", {
      mode: "json",
    }).$type<JsonValue>(),
  },
  (t) => [
    check(
      "actions_evidence_scope",
      sql`CASE
      WHEN json_extract(${t.intent},'$.notice.kind')='event' THEN
        ${t.incidentId} IS NULL AND ${t.kind} IN ('notify','correction')
      ELSE ${t.incidentId} IS NOT NULL END`,
    ),
    foreignKey({
      columns: [t.genesis, t.evidence],
      foreignColumns: [observations.genesis, observations.id],
    }),
    uniqueIndex("actions_dedup").on(t.dedupKey),
    index("actions_due").on(t.status, t.nextAttemptAt),
    index("actions_evidence_kind").on(t.genesis, t.evidence, t.kind),
  ],
)

export const chatCommands = sqliteTable(
  "chat_commands",
  {
    providerId: text("provider_id").notNull(),
    eventId: text("event_id").notNull(),
    ownerUserId: text("owner_user_id").notNull(),
    issueScope: text("issue_scope"),
    passSequence: integer("pass_sequence"),
    reply: text().notNull(),
    handledAt: integer("handled_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.providerId, t.eventId] }),
    index("chat_commands_scope")
      .on(t.issueScope, t.passSequence)
      .where(sql`issue_scope IS NOT NULL`),
  ],
)

export const attempts = sqliteTable(
  "attempts",
  {
    id: text().primaryKey().notNull(),
    actionId: text("action_id")
      .references(() => actions.id)
      .notNull(),
    signerLane: text("signer_lane"),
    startedAt: integer("started_at").notNull(),
    finishedAt: integer("finished_at"),
    status: text({
      enum: [
        "running",
        "delivered",
        "retryable",
        "permanent",
        "unknown",
        "preparing",
        "confirmed",
        "expired",
        "failed",
        "cancelled",
      ],
    }).notNull(),
    request: text({ mode: "json" }).$type<JsonValue>().notNull(),
    receipt: text({ mode: "json" }).$type<JsonValue>(),
  },
  (t) => [
    index("attempts_action_status").on(t.actionId, t.status),
    index("attempts_delivered_message")
      .on(sql`json_extract(${t.receipt},'$.receipt.messageId')`)
      .where(sql`${t.status}='delivered'`),
    uniqueIndex("attempts_active_signer")
      .on(t.signerLane)
      .where(
        sql`${t.signerLane} IS NOT NULL AND ${t.status} IN ('preparing','running','unknown')`,
      ),
  ],
)
