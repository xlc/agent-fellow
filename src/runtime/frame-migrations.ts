import type { StorageCodecs } from "../chain/codecs.ts"
import type {
  RuntimeContext,
  SelectionContext,
} from "../invariants/definition.ts"
import type { assetHubMigrationStorage } from "./asset-hub-storage.ts"
import {
  type MigrationPhase,
  type MigrationState,
  migrationStateSchema,
  observeMigration,
} from "./migrations.ts"

export const assetHubGenesis =
  "0x68d56f15f85d3136970ec16946040bc1752654e906147f7e43e9d539d7c3de2f"
const unresolved = {
  kind: "unknown",
  id: "frame-migrations",
  reason: "The migration has no verified completion evidence",
} as const

export function frameMigrationControls(
  runtime: RuntimeContext,
  codecs: StorageCodecs,
  storage: typeof assetHubMigrationStorage,
) {
  const last = storage.upgrade.resolve(runtime, codecs)
  const cursor = storage.cursor.resolveIfPresent(runtime, codecs)
  const upgrade = { address: { childTrie: null, key: last.key() }, codec: last }
  const position = cursor && {
    address: { childTrie: null, key: cursor.key() },
    codec: cursor,
  }
  const controls = {
    keys: position ? [upgrade.address, position.address] : [upgrade.address],
    mainTriePrefixes: [],
  }
  function phase(
    ctx: SelectionContext,
    previous: MigrationState | null,
  ): MigrationPhase {
    const { installed, execution } = ctx.runtime.get()
    const applied = ctx.storage.value(upgrade).get()
    const current = position && ctx.storage.value(position).get()
    if (current?.type === "Stuck")
      return { kind: "stuck", id: "frame-migrations" }
    const prior = previous?.phase
    if (
      current !== undefined ||
      prior?.kind === "stuck" ||
      (prior?.kind === "unknown" && prior.id === unresolved.id)
    )
      return unresolved
    if (
      applied?.spec_name !== installed.specName ||
      applied.spec_version !== installed.specVersion
    ) {
      const priorHooks =
        execution &&
        applied?.spec_name === execution.specName &&
        applied.spec_version === execution.specVersion
      if (priorHooks && execution.codeHash !== installed.codeHash)
        return {
          kind: "pending",
          id: "runtime-upgrade",
          progress: installed.codeHash,
          startedAt: ctx.blockNumber,
        }
      return {
        kind: "unknown",
        reason: "Upgrade hooks are unconfirmed for the installed runtime",
      }
    }
    return { kind: "idle" }
  }
  function observe(ctx: SelectionContext) {
    const previous =
      ctx.previous === null ? null : migrationStateSchema.parse(ctx.previous)
    return observeMigration(
      phase(ctx, previous),
      { hash: ctx.runtime.get().installed.blockHash, number: ctx.blockNumber },
      ctx.observedAt,
      previous,
      ctx.continuous,
    )
  }
  return { controls, observe }
}
