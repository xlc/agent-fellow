import { defineConfig } from "./src/config.ts"

// Replace example hashes and use the modules supplied by the corresponding implementation units.
const monitoredChain =
  "0x1111111111111111111111111111111111111111111111111111111111111111"
const governanceChain =
  "0x2222222222222222222222222222222222222222222222222222222222222222"

export default defineConfig({
  dryRun: true,
  dataDirectory: "./data",
  freshnessMs: 30_000,
  heartbeatTimeoutMs: 15_000,
  chains: [
    {
      genesis: monitoredChain,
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
      genesis: governanceChain,
      label: "Governance",
      rpc: "wss://governance.example.invalid",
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
      sourceGenesis: monitoredChain,
      checkId: "total-issuance",
      status: "error",
      actions: [
        { kind: "notify", notificationId: "ops" },
        {
          kind: "pause",
          targetGenesis: governanceChain,
          proposal: { id: "pause-example" },
          propose: true,
          vote: "aye",
        },
      ],
    },
    {
      id: "migration-warning",
      sourceGenesis: monitoredChain,
      checkId: "migration-health",
      status: "warning",
      actions: [{ kind: "notify", notificationId: "ops" }],
    },
  ],
})
