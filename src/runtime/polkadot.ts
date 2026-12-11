import {
  assetHubGenesis,
  polkadotChains,
  relayGenesis,
} from "../chain/polkadot-genesis.ts"
import type { CheckProfile } from "../invariants/storage.ts"
import { assetHubStorage } from "./asset-hub-storage.ts"
import { frameMigrationControls } from "./frame-migrations.ts"

const profile: CheckProfile = {
  needsExecutionRuntime: true,
  guard(runtime, codecs) {
    const { controls, observe } = frameMigrationControls(runtime, codecs)
    return {
      controls,
      select(context) {
        const observation = observe(context)
        const { phase } = observation
        if (phase.kind === "unknown")
          return { kind: "unsupported", reason: phase.reason, observation }
        if ("id" in phase && phase.kind !== "complete")
          return {
            kind: "deferred",
            migrationId: phase.id,
            reason: "FRAME runtime migration is unresolved",
            observation,
          }
        return { kind: "ready", observation }
      },
    }
  },
}

export const polkadotIssuanceCheck = assetHubStorage.checks({
  ...profile,
  chains: polkadotChains,
})
export const polkadotCheck = assetHubStorage.checks({
  ...profile,
  chains: [assetHubGenesis, relayGenesis],
})
export const assetHubCheck = assetHubStorage.checks({
  ...profile,
  chains: [assetHubGenesis],
})
