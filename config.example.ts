import {
  assetHubGenesis,
  collectivesGenesis,
  coretimeGenesis,
  peopleGenesis,
  relayGenesis,
} from "./src/chain/polkadot-genesis.ts"
import { defineConfig, type InvariantGroupInput } from "./src/config.ts"

function accountChecks(toleranceDot: string): InvariantGroupInput["checks"] {
  return [
    { id: "account-existence-references" },
    { id: "account-consumer-references" },
    {
      id: "total-issuance",
      category: "accounting",
      settings: { toleranceDot },
    },
  ]
}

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
        // Enable shadow monitoring by setting a minimum in DOT.
        // largeTransfers: { minimumDot: "100000" },
        invariants: [
          {
            module: "./checks/asset-hub/index.ts",
            checks: [
              { id: "migration-health", category: "migration-health" },
              {
                id: "migration-progress",
                category: "migration-health",
                migrationProgressMs: 600_000,
              },
              ...accountChecks("600"),
            ],
          },
        ],
      },
    },
    {
      genesis: collectivesGenesis,
      label: "Polkadot Collectives",
      rpc: "ws://collectives-polkadot:9944",
      monitor: {
        invariants: [
          {
            module: "./checks/collectives/index.ts",
            checks: [...accountChecks("2000"), { id: "scheduler-integrity" }],
          },
        ],
      },
      // Select a verified Pause track before enabling either permission.
      governance: { track: 0, allowProposal: false, allowVote: false },
    },
    {
      genesis: relayGenesis,
      label: "Polkadot Relay",
      rpc: "ws://polkadot:9944",
      monitor: {
        invariants: [
          {
            module: "./checks/relay/index.ts",
            checks: [...accountChecks("30000"), { id: "hrmp-open-requests" }],
          },
        ],
      },
    },
    {
      genesis: peopleGenesis,
      label: "Polkadot People",
      rpc: "ws://people-polkadot:9944",
      monitor: {
        invariants: [
          { module: "./checks/people/index.ts", checks: accountChecks("0.4") },
        ],
      },
    },
    {
      genesis: coretimeGenesis,
      label: "Polkadot Coretime",
      rpc: "ws://coretime-polkadot:9944",
      monitor: {
        invariants: [
          { module: "./checks/coretime/index.ts", checks: accountChecks("2") },
        ],
      },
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
  knownIssues: [
    {
      // docs/known-issues/collectives-stale-scheduler-lookups.md
      id: "collectives-stale-scheduler-lookups",
      genesis: collectivesGenesis,
      checkId: "scheduler-integrity",
      revision: "1",
      status: "error",
      fingerprint:
        "0x25d60f6283a7ad0b2273ac796061c8548cb37505c14a0eb5e7987e8a753a9370",
    },
    {
      // docs/known-issues/relay-hrmp-pending-request-counts.md
      id: "relay-hrmp-pending-request-counts",
      genesis: relayGenesis,
      checkId: "hrmp-open-requests",
      revision: "1",
      status: "error",
      fingerprint:
        "0xeea032032151249250375212eee52a8371dc77408339a929ffaa4bff96adabfd",
    },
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
