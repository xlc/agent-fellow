import {
  assetHubGenesis,
  peopleGenesis,
  relayGenesis,
} from "../../src/chain/polkadot-genesis.ts"
import type { Hex } from "../../src/chain/source.ts"
import {
  defineInvariant,
  type InvariantLevel,
  type Unavailable,
} from "../../src/invariants/definition.ts"
import {
  type Assertion,
  assertionOutcome,
  expect,
} from "../../src/invariants/expect.ts"
import { frameMigrationControls } from "../../src/runtime/frame-migrations.ts"
import {
  type MigrationState,
  migrationProgress as measureMigrationProgress,
} from "../../src/runtime/migrations.ts"

function migrationCheck(
  level: InvariantLevel,
  chains: readonly [Hex, ...Hex[]],
  measure: (
    state: MigrationState,
    deadline?: number,
  ) => Assertion | Unavailable,
) {
  return defineInvariant(level, {
    revision: "1",
    chains,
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
            key: JSON.stringify(assertionOutcome(level, result)),
            observation: state,
            build: ({ computed }) => computed("assertion", () => result),
          }
        },
      }
    },
  })
}

export const migrationHealth = migrationCheck(
  "error",
  [relayGenesis, assetHubGenesis, peopleGenesis],
  ({ phase }) =>
    expect(phase.kind === "stuck" ? phase.id : undefined).toEqual(undefined),
)

export const migrationProgress = migrationCheck(
  "warning",
  [assetHubGenesis],
  measureMigrationProgress,
)
