import {
  assetHubGenesis,
  collectivesGenesis,
  relayGenesis,
} from "./src/chain/polkadot-genesis.ts"
import { defineConfig } from "./src/config.ts"
import { polkadotMonitoringConfig } from "./src/operator/polkadot-config.ts"

const monitoring = polkadotMonitoringConfig()

export default defineConfig({
  ...monitoring,
  dataDirectory: "./data",
  chains: monitoring.chains.map((chain) =>
    chain.genesis === collectivesGenesis
      ? {
          ...chain,
          governance: { track: 0, allowProposal: false, allowVote: false },
        }
      : chain,
  ),
  chatProviders: [
    {
      id: "ops",
      kind: "slack",
      botTokenEnv: "SLACK_BOT_TOKEN",
    },
  ],
  notifications: [
    { id: "ops", providerId: "ops", destination: "slack:C0123456789" },
  ],
  rules: [
    {
      id: "collectives-scheduler",
      sourceGenesis: collectivesGenesis,
      checkId: "scheduler-integrity",
      status: "error",
      actions: [{ kind: "notify", notificationId: "ops" }],
    },
    {
      id: "hrmp-open-requests",
      sourceGenesis: relayGenesis,
      checkId: "hrmp-open-requests",
      status: "error",
      actions: [{ kind: "notify", notificationId: "ops" }],
    },
    {
      id: "issuance-violation",
      sourceGenesis: assetHubGenesis,
      checkId: "total-issuance",
      status: "error",
      actions: [
        { kind: "notify", notificationId: "ops" },
        {
          kind: "pause",
          targetGenesis: collectivesGenesis,
          proposal: { id: "pause-example" },
          propose: true,
          vote: "aye",
        },
      ],
    },
    {
      id: "migration-stuck",
      sourceGenesis: assetHubGenesis,
      checkId: "migration-health",
      status: "error",
      actions: [
        {
          kind: "notify",
          notificationId: "ops",
          repeat: { kind: "interval", intervalMs: 3_600_000 },
        },
      ],
    },
    {
      id: "migration-warning",
      sourceGenesis: assetHubGenesis,
      checkId: "migration-progress",
      status: "warning",
      actions: [{ kind: "notify", notificationId: "ops" }],
    },
  ],
})
