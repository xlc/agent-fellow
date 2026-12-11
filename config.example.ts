import {
  assetHubGenesis,
  collectivesGenesis,
  coretimeGenesis,
  peopleGenesis,
  polkadotChains,
  relayGenesis,
} from "./src/chain/polkadot-genesis.ts"
import { defineConfig } from "./src/config.ts"

export default defineConfig({
  dryRun: true,
  dataDirectory: "./data",
  freshnessMs: 30_000,
  heartbeatTimeoutMs: 15_000,
  chains: [
    {
      genesis: assetHubGenesis,
      label: "Asset Hub",
      rpc: "ws://asset-hub-polkadot:9944",
      monitor: {
        // The private stock node was verified to supply complete main-trie writes.
        trustStorageFeed: true,
        limits: {
          snapshotBatchSize: 1000,
          maxBufferedHeads: 128,
          evaluationTimeoutMs: 240_000,
          fetchConcurrency: 4,
          retainedSyncEvents: 1000,
        },
        invariants: [
          {
            module: "./checks/migration-health.ts",
            checks: [
              { id: "migration-health", category: "migration-health" },
              {
                id: "migration-progress",
                category: "migration-health",
                migrationProgressMs: 600_000,
              },
            ],
          },
        ],
      },
    },
    {
      genesis: collectivesGenesis,
      label: "Polkadot Collectives",
      rpc: "ws://collectives-polkadot:9944",
      monitor: { trustStorageFeed: true },
      // Select a verified Pause track before enabling either permission.
      governance: { track: 0, allowProposal: false, allowVote: false },
    },
    {
      genesis: relayGenesis,
      label: "Polkadot Relay",
      rpc: "ws://polkadot:9944",
      monitor: {
        trustStorageFeed: true,
        limits: { maxBufferedHeads: 128, evaluationTimeoutMs: 240_000 },
      },
    },
    {
      genesis: peopleGenesis,
      label: "Polkadot People",
      rpc: "ws://people-polkadot:9944",
      monitor: { trustStorageFeed: true },
    },
    {
      genesis: coretimeGenesis,
      label: "Polkadot Coretime",
      rpc: "ws://coretime-polkadot:9944",
      monitor: { trustStorageFeed: true },
    },
  ],
  sharedInvariants: [
    {
      module: "./checks/system.ts",
      checks: [
        { id: "account-existence-references" },
        { id: "account-consumer-references" },
      ],
      chains: [...polkadotChains],
    },
    {
      module: "./checks/total-issuance/index.ts",
      checks: [{ id: "total-issuance", category: "accounting" }],
      chains: [...polkadotChains],
    },
  ],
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
