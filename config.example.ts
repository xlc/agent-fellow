import { defineConfig } from "./src/config.ts"
import { collectivesGenesis } from "./src/governance/fellowship-referenda.ts"
import { assetHubGenesis } from "./src/runtime/frame-migrations.ts"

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
            id: "total-issuance",
            module: "./checks/total-issuance/index.ts",
            category: "accounting",
          },
          {
            id: "migration-health",
            module: "./checks/migration-health.ts",
            category: "migration-health",
            migrationProgressMs: 600_000,
          },
        ],
      },
      checks: [
        {
          id: "executable-example",
          intervalMs: 60_000,
          command: { runtime: "bun", entry: "./checks/example-executable.ts" },
        },
      ],
    },
    {
      genesis: collectivesGenesis,
      label: "Polkadot Collectives",
      rpc: "ws://collectives-polkadot:9944",
      // Select a verified Pause track before enabling either permission.
      governance: { track: 0, allowProposal: false, allowVote: false },
    },
  ],
  notifications: [
    {
      id: "ops",
      destination: "slack:C0123456789",
      credentialEnv: ["SLACK_BOT_TOKEN"],
      command: {
        runtime: "bun",
        entry: "./scripts/notify.ts",
      },
    },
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
      checkId: "migration-health",
      status: "warning",
      actions: [{ kind: "notify", notificationId: "ops" }],
    },
  ],
})
