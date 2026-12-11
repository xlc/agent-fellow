import { collectivesGenesis } from "../governance/fellowship-referenda.ts"
import type { CheckProfile } from "../invariants/storage.ts"
import {
  assetHubMigrationStorage,
  assetHubStorage,
} from "./asset-hub-storage.ts"
import { assetHubGenesis, frameMigrationControls } from "./frame-migrations.ts"

export const relayGenesis =
  "0x91b171bb158e2d3848fa23a9f1c25182fb8e20313b2c1eb49219da7a70ce90c3"
export const peopleGenesis =
  "0x67fa177a097bfa18f77ea95ab56e9bcdfeb0e5b8a40e46298bb93e16b6fc5008"
export const coretimeGenesis =
  "0xefb56e30d9b4a24099f88820987d0f45fb645992416535d87650d98e00f46fc4"
export const polkadotChains = [
  assetHubGenesis,
  relayGenesis,
  peopleGenesis,
  coretimeGenesis,
  collectivesGenesis,
] as const

const profile: CheckProfile = {
  needsExecutionRuntime: true,
  guard(runtime, codecs) {
    const { controls, observe } = frameMigrationControls(
      runtime,
      codecs,
      assetHubMigrationStorage,
    )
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
