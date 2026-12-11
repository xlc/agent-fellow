import type { StorageCodecs } from "../chain/codecs.ts"
import { ChainError } from "../chain/source.ts"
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

/** Asset Hub Polkadot v2.7.0, finalized block 24,216,168. See the pinned evidence in Operations. */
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
  if (runtime.genesis !== assetHubGenesis)
    throw new ChainError("unsupported", "Unknown Asset Hub chain")
  const last = storage.upgrade.resolve(runtime, codecs)
  const cursor = storage.cursor.resolve(runtime, codecs)
  const upgrade = { address: { childTrie: null, key: last.key() }, codec: last }
  const position = {
    address: { childTrie: null, key: cursor.key() },
    codec: cursor,
  }
  const controls = {
    keys: [upgrade.address, position.address],
    mainTriePrefixes: [],
  }
  function phase(
    ctx: SelectionContext,
    previous: MigrationState | null,
  ): MigrationPhase {
    const { installed, execution } = ctx.runtime.get()
    const applied = ctx.storage.value(upgrade).get()
    const current = ctx.storage.value(position).get()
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
