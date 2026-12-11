import { assetHubGenesis } from "../src/chain/polkadot-genesis.ts"
import { defineInvariant } from "../src/invariants/definition.ts"
import { frameMigrationControls } from "../src/runtime/frame-migrations.ts"
import { migrationHealth } from "../src/runtime/migrations.ts"

export default defineInvariant({
  id: "migration-health",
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
        const outcome = migrationHealth(
          state,
          ctx.settings.get().migrationProgressMs,
        )
        if (outcome.kind === "unsupported")
          return { ...outcome, observation: state }
        return {
          kind: "run",
          key: JSON.stringify(["frame", outcome]),
          observation: state,
          build: ({ computed }) => computed("migration health", () => outcome),
        }
      },
    }
  },
})
