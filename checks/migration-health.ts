import { assetHubGenesis } from "../src/chain/polkadot-genesis.ts"
import {
  defineInvariant,
  type InvariantMetadata,
  type Unavailable,
} from "../src/invariants/definition.ts"
import {
  type Assertion,
  assertionOutcome,
  expect,
} from "../src/invariants/expect.ts"
import { frameMigrationControls } from "../src/runtime/frame-migrations.ts"
import {
  type MigrationState,
  migrationProgress,
} from "../src/runtime/migrations.ts"

function migrationCheck(
  metadata: InvariantMetadata,
  measure: (
    state: MigrationState,
    deadline?: number,
  ) => Assertion | Unavailable,
) {
  return defineInvariant({
    ...metadata,
    revision: "1",
    chains: [assetHubGenesis],
    needsExecutionRuntime: true,
    declare(runtime, codecs) {
      const { controls, observe } = frameMigrationControls(runtime, codecs)
      return {
        controls,
        data: { keys: [], mainTriePrefixes: [] },
        select(ctx) {
          const state = observe(ctx)
          if (state.phase.kind === "unknown")
            return {
              kind: "unsupported",
              reason: state.phase.reason,
              observation: state,
            }
          const result = measure(state, ctx.settings.get().migrationProgressMs)
          if ("kind" in result) return { ...result, observation: state }
          return {
            kind: "run",
            key: JSON.stringify(assertionOutcome(metadata, result)),
            observation: state,
            build: ({ computed }) => computed(metadata.id, () => result),
          }
        },
      }
    },
  })
}

export const migrationHealth = migrationCheck(
  {
    id: "migration-health",
    message: "A FRAME runtime migration is stuck",
    level: "error",
  },
  ({ phase }) =>
    expect(phase.kind === "stuck" ? phase.id : undefined).toEqual(undefined),
)

export const migrationProgressCheck = migrationCheck(
  {
    id: "migration-progress",
    message:
      "A FRAME runtime migration has reached its progress deadline (milliseconds)",
    level: "warning",
  },
  migrationProgress,
)

export default [migrationHealth, migrationProgressCheck]
