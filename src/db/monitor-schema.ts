import type { BalanceOutlier } from "../chain/event-evidence.ts"
import type {
  BalancePolicy,
  ModelSnapshot,
  OutlierFacts,
} from "../statistics/outliers.ts"

type StoredOutlier = { outlier: BalanceOutlier; live: boolean }

import { sql } from "drizzle-orm"
import {
  blob,
  check,
  foreignKey,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core"
import type { NativeTransfer } from "../chain/event-evidence.ts"
import type { BlockRef } from "../chain/source.ts"
import type { Hex, JsonValue } from "../types.ts"
import type {
  HeadContext,
  ObservationChange,
  RuntimeIdentity,
} from "./state-types.ts"

export const generations = sqliteTable("state_generations", {
  id: text().primaryKey().notNull(),
  base: text({ mode: "json" }).$type<BlockRef>().notNull(),
  status: text({ enum: ["loading", "complete"] }).notNull(),
  createdAt: integer("created_at").notNull(),
})

export const checkpoint = sqliteTable(
  "monitor_checkpoint",
  {
    singleton: integer().primaryKey(),
    genesis: text().$type<Hex>().notNull(),
    generation: text().references(() => generations.id),
    best: text({ mode: "json" }).$type<HeadContext>(),
    finalized: text({ mode: "json" }).$type<BlockRef>(),
    sequence: integer().notNull(),
    evaluationSequence: integer("evaluation_sequence").notNull().default(0),
  },
  (t) => [
    check("checkpoint_singleton", sql`${t.singleton} = 1`),
    check(
      "checkpoint_has_active_state",
      sql`(${t.generation} is null and ${t.best} is null and ${t.finalized} is null) or (${t.generation} is not null and ${t.best} is not null and ${t.finalized} is not null)`,
    ),
  ],
)

export const rawStorage = sqliteTable(
  "raw_storage",
  {
    generation: text()
      .notNull()
      .references(() => generations.id),
    trie: blob({ mode: "buffer" }).notNull(),
    key: blob({ mode: "buffer" }).notNull(),
    value: blob({ mode: "buffer" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.generation, t.trie, t.key] })],
)

export const appliedTransitions = sqliteTable(
  "applied_transitions",
  {
    generation: text()
      .notNull()
      .references(() => generations.id),
    targetHash: text("target_hash").$type<Hex>().notNull(),
    targetNumber: integer("target_number").notNull(),
    target: text({ mode: "json" }).$type<BlockRef>().notNull(),
    source: text({ mode: "json" }).$type<HeadContext>().notNull(),
    kind: text({ enum: ["direct", "net"] }).notNull(),
    observations: text({ mode: "json" })
      .$type<readonly ObservationChange[]>()
      .notNull(),
  },
  (t) => [primaryKey({ columns: [t.generation, t.targetHash] })],
)

export const storageUndo = sqliteTable(
  "storage_undo",
  {
    generation: text()
      .notNull()
      .references(() => generations.id),
    targetHash: text("target_hash").$type<Hex>().notNull(),
    trie: blob({ mode: "buffer" }).notNull(),
    key: blob({ mode: "buffer" }).notNull(),
    value: blob({ mode: "buffer" }),
  },
  (t) => [
    primaryKey({ columns: [t.generation, t.targetHash, t.trie, t.key] }),
    foreignKey({
      columns: [t.generation, t.targetHash],
      foreignColumns: [
        appliedTransitions.generation,
        appliedTransitions.targetHash,
      ],
    }),
  ],
)

export const runtimeMetadata = sqliteTable("runtime_metadata", {
  id: text().$type<RuntimeIdentity>().primaryKey().notNull(),
  codeHash: text("code_hash").$type<Hex>().notNull(),
  metadataHash: text("metadata_hash").$type<Hex>().notNull(),
  specName: text("spec_name").notNull(),
  specVersion: integer("spec_version").notNull(),
  metadata: blob({ mode: "buffer" }).notNull(),
})

export const migrationObservations = sqliteTable("migration_observations", {
  id: text().primaryKey().notNull(),
  state: text({ mode: "json" })
    .$type<{ readonly state: JsonValue }>()
    .notNull(),
})

export const retractableResults = sqliteTable(
  "retractable_results",
  {
    id: text().primaryKey().notNull(),
    blockHash: text("block_hash").$type<Hex>().notNull(),
    blockNumber: integer("block_number").notNull(),
  },
  (t) => [index("retractable_results_block").on(t.blockNumber, t.blockHash)],
)

export const resultOutbox = sqliteTable(
  "result_outbox",
  {
    id: text().primaryKey().notNull(),
    sequence: integer().notNull(),
    ordinal: integer().notNull(),
    frame: blob({ mode: "buffer" }).notNull(),
  },
  (t) => [uniqueIndex("result_outbox_order").on(t.sequence, t.ordinal)],
)

export const syncEvents = sqliteTable("sync_events", {
  id: integer().primaryKey(),
  reason: text().notNull(),
  from: text("from_block", { mode: "json" }).$type<BlockRef>().notNull(),
  to: text("to_block", { mode: "json" }).$type<BlockRef>().notNull(),
})

export const eventProgress = sqliteTable("event_progress", {
  singleton: integer().primaryKey(),
  start: integer().notNull(),
  through: integer().notNull(),
  active: integer({ mode: "boolean" }).notNull(),
})

export const eventGaps = sqliteTable(
  "event_gaps",
  {
    height: integer().primaryKey(),
    error: text().notNull(),
    retryAt: integer("retry_at"),
  },
  (t) => [index("event_gaps_due").on(t.retryAt)],
)

export const eventScans = sqliteTable(
  "event_scans",
  {
    hash: text().$type<Hex>().primaryKey().notNull(),
    height: integer().notNull(),
    branch: text({ enum: ["selected", "orphaned", "finalized"] }).notNull(),
    minimum: text(),
    live: integer({ mode: "boolean" }).notNull(),
    matches: text({ mode: "json" }).$type<NativeTransfer[]>().notNull(),
    error: text(),
    retryAt: integer("retry_at"),
  },
  (t) => [
    index("event_scans_branch_height").on(t.branch, t.height),
    index("event_scans_empty_height")
      .on(t.height)
      .where(sql`${t.matches} = '[]'`),
  ],
)

export const outlierPolicies = sqliteTable("outlier_policies", {
  start: integer().primaryKey(),
  revision: text().notNull(),
  settings: text({ mode: "json" }).$type<BalancePolicy | null>(),
})

export const outlierWindows = sqliteTable("outlier_windows", {
  start: integer().primaryKey(),
  end: integer().notNull(),
  policy: integer().notNull(),
  model: text({ mode: "json" }).$type<ModelSnapshot>().notNull(),
})

export const outlierBlocks = sqliteTable(
  "outlier_blocks",
  {
    hash: text().$type<Hex>().primaryKey().notNull(),
    height: integer().notNull(),
    branch: text({ enum: ["selected", "orphaned", "finalized"] }).notNull(),
    facts: text({ mode: "json" }).$type<OutlierFacts>().notNull(),
    findings: text({ mode: "json" }).$type<StoredOutlier[]>().notNull(),
    burstEvaluated: integer("burst_evaluated", { mode: "boolean" }).notNull(),
  },
  (t) => [
    index("outlier_blocks_height").on(t.height),
    index("outlier_blocks_branch_height").on(t.branch, t.height),
  ],
)
