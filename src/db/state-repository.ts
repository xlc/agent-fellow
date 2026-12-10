import { Database } from "bun:sqlite"
import { fileURLToPath } from "node:url"
import { isDeepStrictEqual } from "node:util"
import { and, eq, gt, sql } from "drizzle-orm"
import { migrate } from "drizzle-orm/bun-sqlite/migrator"
import type {
  BlockRef,
  RuntimeDescriptor,
  StorageChange,
} from "../chain/source.ts"
import { PROTOCOL_VERSION } from "../core/protocol.ts"
import { type Hex, hashSchema, jsonValueSchema } from "../types.ts"
import { asBytes, decodeStorage, encodeAddress } from "./bytes.ts"
import { type DatabaseConnection, openDatabase } from "./connection.ts"
import {
  appliedTransitions,
  checkpoint,
  generations,
  migrationObservations,
  retractableResults,
  runtimeMetadata,
  storageUndo,
  syncEvents,
} from "./monitor-schema.ts"
import { Outbox } from "./outbox.ts"
import {
  type ActiveState,
  type Evaluation,
  type GenerationActivation,
  type MigrationObservation,
  type MonitorCheckpoint,
  type ObservationChange,
  type Rollback,
  type RuntimeIdentity,
  runtimeIdentity,
  type StagedRollback,
  type TransitionCommit,
} from "./state-types.ts"

const migrationsFolder = fileURLToPath(
  new URL("../../drizzle/monitor/", import.meta.url),
)

type StorageRow = {
  trie: Uint8Array
  key: Uint8Array
  value: Uint8Array | null
}

function sameBlock(left: BlockRef, right: BlockRef): boolean {
  return (
    left.hash === right.hash &&
    left.number === right.number &&
    left.parentHash === right.parentHash &&
    left.stateRoot === right.stateRoot
  )
}

function assertFinality(previous: BlockRef, next: BlockRef) {
  if (
    next.number < previous.number ||
    (next.number === previous.number && !sameBlock(previous, next))
  ) {
    throw new Error("Finality conflicts with the durable boundary")
  }
}

function assertPath(
  anchor: BlockRef,
  best: BlockRef,
  path: readonly Rollback[],
) {
  let block = anchor
  for (const edge of path) {
    if (
      !sameBlock(block, edge.from.block) ||
      edge.to.number <= block.number ||
      edge.to.hash === block.hash
    ) {
      throw new Error("Disconnected rollback path")
    }
    const adjacent = edge.to.number === block.number + 1
    if (
      (adjacent && edge.to.parentHash !== block.hash) ||
      (!adjacent && edge.kind === "direct")
    ) {
      throw new Error("Rollback link conflicts with its block parent")
    }
    block = edge.to
  }
  if (!sameBlock(block, best))
    throw new Error("Rollback path does not reach the new best block")
}

export function openStateRepository(
  path: string,
  expectedGenesis: Hex,
): StateRepository {
  const genesis = hashSchema.parse(expectedGenesis)
  if (path !== ":memory:") {
    // Probe an existing file read-only before changing its journal mode or running migrations.
    if (Bun.file(path).size > 0) {
      using existing = new Database(path, { readonly: true })
      checkIdentity(existing, genesis)
    }
  }
  const connection = openDatabase(path)
  try {
    checkIdentity(connection.native, genesis)
    migrate(connection.db, { migrationsFolder })
    connection.db
      .insert(checkpoint)
      .values({ singleton: 1, genesis, sequence: 0 })
      .onConflictDoNothing()
      .run()
    const repository = new StateRepository(connection, genesis)
    repository.readCheckpoint()
    return repository
  } catch (error) {
    connection.close()
    throw error
  }
}

function checkIdentity(native: Database, genesis: Hex) {
  const names = native
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    )
    .all()
  if (names.some(({ name }) => name === "monitor_checkpoint")) {
    const stored = native
      .query<{ genesis: string }, []>(
        "SELECT genesis FROM monitor_checkpoint WHERE singleton = 1",
      )
      .get()
    if (stored && stored.genesis !== genesis)
      throw new Error("Monitor database genesis mismatch")
  } else if (names.some(({ name }) => name !== "__drizzle_migrations")) {
    throw new Error("Existing database is not a monitor database")
  }
}

export class StateRepository {
  readonly outbox: Outbox
  private readonly imports = new Set<string>()
  private readonly upsertRaw
  private readonly deleteRaw
  private readonly insertUndo

  constructor(
    private readonly connection: DatabaseConnection,
    readonly genesis: Hex,
  ) {
    this.outbox = new Outbox(connection, genesis)
    const native = connection.native
    this.upsertRaw = native.query(
      "INSERT INTO raw_storage (generation, trie, key, value) VALUES (?1, ?2, ?3, ?4) " +
        "ON CONFLICT (generation, trie, key) DO UPDATE SET value = excluded.value",
    )
    this.deleteRaw = native.query(
      "DELETE FROM raw_storage WHERE generation = ?1 AND trie = ?2 AND key = ?3",
    )
    this.insertUndo = native.query(
      "INSERT INTO storage_undo (generation, target_hash, trie, key, value) VALUES (?1, ?2, ?3, ?4, ?5)",
    )
  }

  close() {
    this.connection.close()
  }

  private get db() {
    return this.connection.db
  }
  private get native() {
    return this.connection.native
  }

  readCheckpoint(): MonitorCheckpoint {
    const row = this.db
      .select()
      .from(checkpoint)
      .where(eq(checkpoint.singleton, 1))
      .get()
    if (row?.genesis !== this.genesis)
      throw new Error("Missing or mismatched monitor checkpoint")
    const { generation, best, finalized, sequence } = row
    if (!Number.isSafeInteger(sequence) || sequence < 0)
      throw new Error("Invalid persisted result sequence")
    if (generation === null && best === null && finalized === null) {
      return { genesis: this.genesis, sequence, active: null }
    }
    if (generation === null || best === null || finalized === null)
      throw new Error("Incomplete monitor checkpoint")
    return {
      genesis: this.genesis,
      sequence,
      active: { generation, best, finalized },
    }
  }

  *iterateState(
    generation: string,
  ): IterableIterator<StorageChange & { value: Uint8Array }> {
    const statement = this.native.prepare<StorageRow, [string]>(
      "SELECT trie, key, value FROM raw_storage WHERE generation = ?1 ORDER BY trie, key",
    )
    try {
      for (const row of statement.iterate(generation)) {
        yield { ...decodeStorage(row), value: asBytes(row.value) }
      }
    } finally {
      statement.finalize()
    }
  }

  findRollback(target: Hex): Rollback | undefined {
    const active = this.readCheckpoint().active
    if (!active) return undefined
    const edge = this.readLink(active.generation, target)
    if (!edge || edge.targetNumber <= active.finalized.number) return undefined
    return {
      kind: edge.kind,
      from: edge.source,
      to: edge.target,
      observations: edge.observations,
      undo: this.iterateUndo(active.generation, target),
    }
  }

  private *iterateUndo(
    generation: string,
    target: Hex,
  ): IterableIterator<StorageChange> {
    const statement = this.native.prepare<StorageRow, [string, Hex]>(
      "SELECT trie, key, value FROM storage_undo WHERE generation = ?1 AND target_hash = ?2 ORDER BY trie, key",
    )
    try {
      for (const row of statement.iterate(generation, target))
        yield decodeStorage(row)
    } finally {
      statement.finalize()
    }
  }

  readObservations(): MigrationObservation[] {
    return this.db
      .select()
      .from(migrationObservations)
      .all()
      .map(({ id, state }) => ({ id, observation: state }))
  }

  readRuntime(
    identity: RuntimeIdentity,
  ): Omit<RuntimeDescriptor, "blockHash"> | undefined {
    const row = this.db
      .select()
      .from(runtimeMetadata)
      .where(eq(runtimeMetadata.id, identity))
      .get()
    if (!row) return undefined
    return {
      codeHash: row.codeHash,
      metadataHash: row.metadataHash,
      specName: row.specName,
      specVersion: row.specVersion,
      metadata: asBytes(row.metadata),
    }
  }

  *iterateRetractableResults(afterHeight = -1) {
    const finalized = this.readCheckpoint().active?.finalized.number ?? -1
    const statement = this.native.prepare<
      { id: string; blockHash: Hex; blockNumber: number },
      [number]
    >(
      "SELECT id, block_hash AS blockHash, block_number AS blockNumber FROM retractable_results " +
        "WHERE block_number > ?1 ORDER BY block_number, block_hash",
    )
    try {
      yield* statement.iterate(Math.max(finalized, afterHeight))
    } finally {
      statement.finalize()
    }
  }

  beginGeneration(base: BlockRef): string {
    const id = crypto.randomUUID()
    this.db
      .insert(generations)
      .values({ id, base, status: "loading", createdAt: Date.now() })
      .run()
    this.imports.add(id)
    return id
  }

  writeSnapshotBatch(generation: string, rows: readonly StorageChange[]) {
    this.transaction(() => {
      this.assertImport(generation, "loading")
      for (const row of rows) this.writeRaw(generation, row)
    })
  }

  completeGeneration(generation: string, coveredBlock: Hex) {
    this.transaction(() => {
      const row = this.assertImport(generation, "loading")
      if (row.base.hash !== coveredBlock)
        throw new Error("Snapshot coverage has a different block hash")
      this.db
        .update(generations)
        .set({ status: "complete" })
        .where(eq(generations.id, generation))
        .run()
    })
  }

  abandonGeneration(generation: string) {
    this.imports.delete(generation)
  }

  activateGeneration(input: GenerationActivation): MonitorCheckpoint {
    const committed = this.transaction(() => {
      const current = this.expectCheckpoint(input.expected)
      this.assertImport(input.generation, "complete")
      if (current.active)
        assertFinality(current.active.finalized, input.finalized)
      assertPath(input.finalized, input.best.block, input.path)
      this.writeMetadata(input.metadata)
      for (const edge of input.path) this.writeRollback(input.generation, edge)
      this.db.delete(migrationObservations).run()
      this.writeObservations(input.observations)
      const active = current.active
      const retained =
        active && sameBlock(active.best.block, input.best.block)
          ? active.best.block
          : active?.finalized
      return this.commitEvaluation(
        input.generation,
        current,
        input,
        retained?.number ?? -1,
      )
    })
    this.imports.delete(input.generation)
    return committed
  }

  commitTransition(input: TransitionCommit): MonitorCheckpoint {
    return this.transaction(() => {
      const current = this.expectCheckpoint(input.expected)
      const active = this.requireActive(current)
      const boundary = input.finalized
      assertFinality(active.finalized, boundary)
      assertPath(input.anchor, input.best.block, input.path)
      const { anchor } = input
      const retained = this.isEndpoint(active, anchor)
      if (
        !retained &&
        (!sameBlock(anchor, boundary) ||
          boundary.number <= active.finalized.number)
      ) {
        throw new Error(
          "Rollback anchor is neither retained nor a new finalized baseline",
        )
      }
      const finalizedOnPath =
        boundary.number <= anchor.number
          ? sameBlock(boundary, anchor) || this.isEndpoint(active, boundary)
          : input.path.some(({ to }) => sameBlock(to, boundary))
      if (!finalizedOnPath)
        throw new Error("Finalized block is off the replacement path")
      const sameHead = sameBlock(active.best.block, input.best.block)
      if (
        sameHead &&
        input.path.length === 0 &&
        boundary.number < input.best.block.number
      ) {
        const changedContext = !isDeepStrictEqual(active.best, input.best)
        if (
          changedContext ||
          input.changes.length > 0 ||
          input.observations?.length
        ) {
          throw new Error("Same-head state changes require replacement undo")
        }
      }

      if (anchor.number < active.best.block.number) {
        this.removeSuffix(active.generation, anchor.number)
      }
      this.writeMetadata(input.metadata)
      for (const edge of input.path) {
        if (edge.to.number > boundary.number)
          this.writeRollback(active.generation, edge)
      }
      this.writeObservations(input.observations)
      const shared = sameHead
        ? active.best.block
        : retained
          ? anchor
          : active.finalized
      return this.commitEvaluation(
        active.generation,
        current,
        input,
        shared.number,
      )
    })
  }

  /** The synchronizer supplies verified ancestry and pinned state for a split net transition. */
  advanceFinality(
    expected: MonitorCheckpoint,
    finalized: BlockRef,
    rebase?: StagedRollback,
    metadata?: readonly RuntimeDescriptor[],
  ): MonitorCheckpoint {
    return this.transaction(() => {
      const current = this.expectCheckpoint(expected)
      const active = this.requireActive(current)
      assertFinality(active.finalized, finalized)
      if (finalized.number > active.best.block.number)
        throw new Error("Finality is ahead of the applied head")
      if (this.isEndpoint(active, finalized)) {
        if (rebase) throw new Error("Finalized endpoint needs no rebase")
      } else {
        this.rebaseFinality(active, finalized, rebase, metadata)
      }
      this.db
        .update(checkpoint)
        .set({ finalized })
        .where(eq(checkpoint.singleton, 1))
        .run()
      return { ...current, active: { ...active, finalized } }
    })
  }

  private rebaseFinality(
    active: ActiveState,
    finalized: BlockRef,
    rebase: StagedRollback | undefined,
    metadata: readonly RuntimeDescriptor[] | undefined,
  ) {
    if (!rebase || !sameBlock(rebase.from.block, finalized))
      throw new Error("Finality needs a rebased rollback link")
    const old = this.readLink(active.generation, rebase.to.hash)
    if (old?.kind !== "net" || !sameBlock(old.target, rebase.to))
      throw new Error("Rebase target is not a retained net link")
    if (
      old.source.block.number >= finalized.number ||
      finalized.number >= old.targetNumber
    ) {
      throw new Error("Finality is outside the net transition being rebased")
    }
    assertPath(finalized, old.target, [rebase])
    this.native.run(
      "DELETE FROM storage_undo WHERE generation = ?1 AND target_hash = ?2",
      [active.generation, old.targetHash],
    )
    this.db
      .delete(appliedTransitions)
      .where(
        and(
          eq(appliedTransitions.generation, active.generation),
          eq(appliedTransitions.targetHash, old.targetHash),
        ),
      )
      .run()
    this.writeMetadata(metadata)
    this.writeRollback(active.generation, rebase)
  }

  private commitEvaluation(
    generation: string,
    current: MonitorCheckpoint,
    input: Evaluation,
    retainedHeight: number,
  ): MonitorCheckpoint {
    const sequence = current.sequence + 1
    if (!Number.isSafeInteger(sequence))
      throw new Error("Monitor result sequence exhausted")
    for (const change of input.changes) this.writeRaw(generation, change)
    this.assertRuntimes(input.best.runtimes)
    this.writeResults(sequence, input, retainedHeight)
    if (input.syncEvent)
      this.db.insert(syncEvents).values(input.syncEvent).run()
    const active = { generation, best: input.best, finalized: input.finalized }
    this.db
      .update(checkpoint)
      .set({ ...active, sequence })
      .where(eq(checkpoint.singleton, 1))
      .run()
    return { genesis: this.genesis, sequence, active }
  }

  private writeResults(
    sequence: number,
    input: Evaluation,
    retainedHeight: number,
  ) {
    const { hash, number } = input.best.block
    const envelope = {
      version: PROTOCOL_VERSION,
      genesis: this.genesis,
      sequence,
      block: { hash, number },
    } as const
    let ordinal = 0
    const nextId = () => `${this.genesis}:${sequence}:${ordinal}`
    for (const orphanedResultId of input.orphans ?? []) {
      const result = this.db
        .delete(retractableResults)
        .where(eq(retractableResults.id, orphanedResultId))
        .returning()
        .get()
      if (
        !result ||
        result.blockHash === hash ||
        result.blockNumber <= retainedHeight
      ) {
        throw new Error("Invalid orphaned result")
      }
      this.outbox.enqueue(
        { ...envelope, kind: "correction", id: nextId(), orphanedResultId },
        ordinal++,
      )
    }
    const unclassified = this.native
      .query(
        "SELECT 1 FROM retractable_results WHERE block_number > ?1 OR (block_number = ?1 AND block_hash <> ?2) LIMIT 1",
      )
      .get(number, hash)
    if (unclassified)
      throw new Error("Replacement leaves an unclassified orphaned result")

    const checks = new Set<string>()
    for (const result of input.results) {
      if (checks.has(result.checkId))
        throw new Error("Duplicate result for a check in one commit")
      checks.add(result.checkId)
      const id = nextId()
      this.outbox.enqueue(
        { ...result, ...envelope, kind: "result", id },
        ordinal++,
      )
      if (number > input.finalized.number) {
        this.db
          .insert(retractableResults)
          .values({ id, blockNumber: number, blockHash: hash })
          .run()
      }
    }
  }

  private writeRaw(generation: string, change: StorageChange) {
    const [trie, key] = encodeAddress(change)
    if (change.value === null) this.deleteRaw.run(generation, trie, key)
    else this.upsertRaw.run(generation, trie, key, asBytes(change.value))
  }

  private writeRollback(generation: string, edge: StagedRollback) {
    this.assertRuntimes(edge.from.runtimes)
    this.db
      .insert(appliedTransitions)
      .values({
        generation,
        kind: edge.kind,
        source: edge.from,
        targetHash: edge.to.hash,
        targetNumber: edge.to.number,
        target: edge.to,
        observations: edge.observations,
      })
      .run()
    for (const change of edge.undo) {
      const [trie, key] = encodeAddress(change)
      this.insertUndo.run(
        generation,
        edge.to.hash,
        trie,
        key,
        change.value === null ? null : asBytes(change.value),
      )
    }
  }

  private writeMetadata(metadata: readonly RuntimeDescriptor[] = []) {
    for (const {
      codeHash,
      metadataHash,
      specName,
      specVersion,
      metadata: bytes,
    } of metadata) {
      this.db
        .insert(runtimeMetadata)
        .values({
          id: runtimeIdentity({ codeHash, metadataHash }),
          codeHash,
          metadataHash,
          specName,
          specVersion,
          metadata: Buffer.from(asBytes(bytes)),
        })
        .onConflictDoNothing()
        .run()
    }
  }

  private assertRuntimes(ids: readonly RuntimeIdentity[]) {
    for (const id of ids) {
      if (
        !this.db
          .select({ id: runtimeMetadata.id })
          .from(runtimeMetadata)
          .where(eq(runtimeMetadata.id, id))
          .get()
      ) {
        throw new Error("Missing referenced runtime metadata")
      }
    }
  }

  private writeObservations(changes: readonly ObservationChange[] = []) {
    for (const { id, observation } of changes) {
      if (observation === null)
        this.db
          .delete(migrationObservations)
          .where(eq(migrationObservations.id, id))
          .run()
      else {
        const state = { state: jsonValueSchema.parse(observation.state) }
        this.db
          .insert(migrationObservations)
          .values({ id, state })
          .onConflictDoUpdate({
            target: migrationObservations.id,
            set: { state },
          })
          .run()
      }
    }
  }

  private removeSuffix(generation: string, afterHeight: number) {
    const suffix = and(
      eq(appliedTransitions.generation, generation),
      gt(appliedTransitions.targetNumber, afterHeight),
    )
    this.db
      .delete(storageUndo)
      .where(
        and(
          eq(storageUndo.generation, generation),
          sql`${storageUndo.targetHash} IN (
      ${this.db.select({ hash: appliedTransitions.targetHash }).from(appliedTransitions).where(suffix)}
    )`,
        ),
      )
      .run()
    this.db.delete(appliedTransitions).where(suffix).run()
  }

  private isEndpoint(active: ActiveState, block: BlockRef) {
    if (
      sameBlock(active.finalized, block) ||
      sameBlock(active.best.block, block)
    )
      return true
    if (
      block.number <= active.finalized.number ||
      block.number >= active.best.block.number
    )
      return false
    const link = this.readLink(active.generation, block.hash)
    return link !== undefined && sameBlock(link.target, block)
  }

  private readLink(generation: string, hash: Hex) {
    return this.db
      .select()
      .from(appliedTransitions)
      .where(
        and(
          eq(appliedTransitions.generation, generation),
          eq(appliedTransitions.targetHash, hash),
        ),
      )
      .get()
  }

  private expectCheckpoint(expected: MonitorCheckpoint) {
    const current = this.readCheckpoint()
    const left = current.active
    const right = expected.active
    const matches =
      left === null || right === null
        ? left === right
        : left.generation === right.generation &&
          sameBlock(left.best.block, right.best.block) &&
          sameBlock(left.finalized, right.finalized)
    if (
      !matches ||
      current.sequence !== expected.sequence ||
      expected.genesis !== this.genesis
    ) {
      throw new Error("Monitor checkpoint changed while preparing the write")
    }
    return current
  }

  private requireActive(checkpoint: MonitorCheckpoint): ActiveState {
    if (!checkpoint.active) throw new Error("No active monitor generation")
    return checkpoint.active
  }

  private assertImport(id: string, status: "loading" | "complete") {
    const row = this.db
      .select()
      .from(generations)
      .where(eq(generations.id, id))
      .get()
    if (!this.imports.has(id) || row?.status !== status)
      throw new Error(`Expected a ${status} inactive generation`)
    return row
  }

  /** Reclaim at most one batch per call. Never delete outbox rows here. */
  cleanup(limit: number, syncEventsToKeep: number): number {
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new Error("Invalid cleanup batch size")
    if (!Number.isSafeInteger(syncEventsToKeep) || syncEventsToKeep < 0)
      throw new Error("Invalid sync event retention")
    return this.transaction(() => {
      const active = this.readCheckpoint().active
      const inactive = this.native
        .query<{ id: string }, [string | null, string]>(
          "SELECT id FROM state_generations WHERE id IS NOT ?1 " +
            "AND id NOT IN (SELECT value FROM json_each(?2)) ORDER BY created_at LIMIT 1",
        )
        .get(active?.generation ?? null, JSON.stringify([...this.imports]))
      if (inactive) return this.cleanupGeneration(inactive.id, limit)

      if (active) {
        const params = [active.generation, active.finalized.number, limit]
        const undo = this.native.run(
          `DELETE FROM storage_undo WHERE rowid IN (
          SELECT rowid FROM storage_undo WHERE generation = ?1 AND target_hash IN (
            SELECT target_hash FROM applied_transitions WHERE generation = ?1 AND target_number <= ?2
          ) LIMIT ?3
        )`,
          params,
        ).changes
        if (undo) return undo
        const links = this.native.run(
          `DELETE FROM applied_transitions WHERE rowid IN (
          SELECT rowid FROM applied_transitions WHERE generation = ?1 AND target_number <= ?2 LIMIT ?3
        )`,
          params,
        ).changes
        if (links) return links
        const results = this.native.run(
          `DELETE FROM retractable_results WHERE id IN (
          SELECT id FROM retractable_results WHERE block_number <= ?1 LIMIT ?2
        )`,
          [active.finalized.number, limit],
        ).changes
        if (results) return results
      }

      const events = this.native.run(
        `DELETE FROM sync_events WHERE id IN (
        SELECT id FROM sync_events WHERE id <= (
          SELECT id FROM sync_events ORDER BY id DESC LIMIT 1 OFFSET ?1
        ) LIMIT ?2
      )`,
        [syncEventsToKeep, limit],
      ).changes
      if (events) return events
      return this.native.run(
        `DELETE FROM runtime_metadata WHERE id IN (
        SELECT id FROM runtime_metadata AS metadata
        WHERE NOT EXISTS (SELECT 1 FROM monitor_checkpoint, json_each(best, '$.runtimes') WHERE value = metadata.id)
          AND NOT EXISTS (SELECT 1 FROM applied_transitions, json_each(source, '$.runtimes') WHERE value = metadata.id)
        LIMIT ?1
      )`,
        [limit],
      ).changes
    })
  }

  private cleanupGeneration(generation: string, limit: number): number {
    // Delete dependents before parents without an unbounded cascading write.
    for (const table of [
      "raw_storage",
      "storage_undo",
      "applied_transitions",
    ]) {
      const deleted = this.native.run(
        `DELETE FROM ${table} WHERE rowid IN (
        SELECT rowid FROM ${table} WHERE generation = ?1 LIMIT ?2
      )`,
        [generation, limit],
      ).changes
      if (deleted) return deleted
    }
    return this.native.run("DELETE FROM state_generations WHERE id = ?1", [
      generation,
    ]).changes
  }

  private transaction<T>(write: () => T): T {
    return this.native.transaction(write).immediate()
  }
}
