import { assetHubGenesis } from "../chain/polkadot-genesis.ts"
import { type ConfigInput, defineConfig } from "../config.ts"

export type StarterChat =
  | { kind: "slack" | "telegram"; destination: string; tokenEnv: string }
  | { kind: "matrix"; destination: string; tokenEnv: string; baseUrl: string }

export type StarterOptions = {
  rpc?: string
  rpcEnv?: string
  issuanceToleranceDot?: string
  chat?: StarterChat
}

const notificationRules = [
  {
    id: "account-consumer-references-error",
    checkId: "account-consumer-references",
    status: "error",
  },
  { id: "total-issuance-error", checkId: "total-issuance", status: "error" },
  {
    id: "migration-health-error",
    checkId: "migration-health",
    status: "error",
  },
  {
    id: "migration-health-warning",
    checkId: "migration-progress",
    status: "warning",
  },
] as const

export function assetHubStarter(options: StarterOptions = {}): ConfigInput {
  const { rpcEnv, chat } = options
  const rpc = rpcEnv ? (process.env[rpcEnv] ?? "") : options.rpc
  const chatProviders: ConfigInput["chatProviders"] = chat
    ? [
        chat.kind === "matrix"
          ? {
              id: "ops",
              kind: "matrix",
              baseUrl: chat.baseUrl,
              accessTokenEnv: chat.tokenEnv,
            }
          : { id: "ops", kind: chat.kind, botTokenEnv: chat.tokenEnv },
      ]
    : []
  return defineConfig({
    dryRun: true,
    dataDirectory: "/var/lib/agent-fellow",
    chains: [
      {
        genesis: assetHubGenesis,
        label: "Polkadot Asset Hub",
        rpc: rpc ?? "ws://asset-hub-polkadot:9944",
        monitor: {
          invariants: [
            {
              module: "./checks/asset-hub/index.ts",
              checks: [
                { id: "account-consumer-references" },
                {
                  id: "total-issuance",
                  category: "accounting",
                  settings: {
                    toleranceDot: options.issuanceToleranceDot ?? "600",
                  },
                },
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
    ],
    chatProviders,
    notifications: chat
      ? [{ id: "ops", providerId: "ops", destination: chat.destination }]
      : [],
    rules: chat
      ? notificationRules.map((rule) => ({
          ...rule,
          sourceGenesis: assetHubGenesis,
          actions: [{ kind: "notify", notificationId: "ops" }],
        }))
      : [],
  })
}
