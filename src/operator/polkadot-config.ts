import {
  assetHubGenesis,
  collectivesGenesis,
  coretimeGenesis,
  peopleGenesis,
  relayGenesis,
} from "../chain/polkadot-genesis.ts"
import {
  type ConfigInput,
  ConfigurationError,
  type InvariantGroupInput,
} from "../config.ts"

export type DeploymentChat =
  | { kind: "slack" | "telegram"; destination: string; tokenEnv: string }
  | { kind: "matrix"; destination: string; tokenEnv: string; baseUrl: string }

export const polkadotNetworks = [
  {
    id: "asset-hub",
    genesis: assetHubGenesis,
    label: "Asset Hub",
    service: "asset-hub-polkadot",
    rpcEnv: "ASSET_HUB_RPC",
    toleranceDot: "600",
  },
  {
    id: "collectives",
    genesis: collectivesGenesis,
    label: "Polkadot Collectives",
    service: "collectives-polkadot",
    rpcEnv: "COLLECTIVES_RPC",
    toleranceDot: "2000",
  },
  {
    id: "relay",
    genesis: relayGenesis,
    label: "Polkadot Relay",
    service: "polkadot",
    rpcEnv: "RELAY_RPC",
    toleranceDot: "30000",
  },
  {
    id: "people",
    genesis: peopleGenesis,
    label: "Polkadot People",
    service: "people-polkadot",
    rpcEnv: "PEOPLE_RPC",
    toleranceDot: "0.4",
  },
  {
    id: "coretime",
    genesis: coretimeGenesis,
    label: "Polkadot Coretime",
    service: "coretime-polkadot",
    rpcEnv: "CORETIME_RPC",
    toleranceDot: "2",
  },
] as const

type Network = (typeof polkadotNetworks)[number]
type Endpoint = { rpc: string } | { rpcEnv: string }
export type DeploymentOptions = {
  endpoints?: Partial<Record<Network["id"], Endpoint>>
  chat?: DeploymentChat
}

const knownIssues: NonNullable<ConfigInput["knownIssues"]> = [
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
]

function resolveRpc(
  network: Network,
  endpoints: DeploymentOptions["endpoints"],
) {
  if (!endpoints) return `ws://${network.service}:9944`
  const endpoint = endpoints[network.id]
  if (!endpoint)
    throw new ConfigurationError(`Set an RPC endpoint for ${network.label}.`)
  if ("rpc" in endpoint) return endpoint.rpc
  const rpc = process.env[endpoint.rpcEnv]
  if (!rpc?.trim())
    throw new ConfigurationError(`Set ${endpoint.rpcEnv} for ${network.label}.`)
  return rpc
}

function monitoredChecks({ id, toleranceDot }: Network) {
  const checks: InvariantGroupInput["checks"] = [
    { id: "account-existence-references" },
    { id: "account-consumer-references" },
    {
      id: "total-issuance",
      category: "accounting",
      settings: { toleranceDot },
    },
  ]
  if (id === "asset-hub")
    checks.unshift(
      { id: "migration-health", category: "migration-health" },
      {
        id: "migration-progress",
        category: "migration-health",
        migrationProgressMs: 600_000,
      },
    )
  if (id === "relay") checks.push({ id: "hrmp-open-requests" })
  if (id === "collectives") checks.push({ id: "scheduler-integrity" })
  return checks
}

export function polkadotMonitoringConfig({
  endpoints,
  chat,
}: DeploymentOptions = {}): ConfigInput {
  const monitors = polkadotNetworks.map((network) => ({
    network,
    checks: monitoredChecks(network),
  }))
  const config: ConfigInput = {
    dryRun: true,
    dataDirectory: "/var/lib/agent-fellow",
    chains: monitors.map(({ network, checks }) => ({
      genesis: network.genesis,
      label: network.label,
      rpc: resolveRpc(network, endpoints),
      monitor: {
        invariants: [{ module: `./checks/${network.id}/index.ts`, checks }],
      },
    })),
    knownIssues: knownIssues.map((issue) => ({ ...issue })),
  }
  if (!chat) return config

  config.chatProviders = [
    chat.kind === "matrix"
      ? {
          id: "ops",
          kind: chat.kind,
          baseUrl: chat.baseUrl,
          accessTokenEnv: chat.tokenEnv,
        }
      : { id: "ops", kind: chat.kind, botTokenEnv: chat.tokenEnv },
  ]
  config.notifications = [
    { id: "ops", providerId: "ops", destination: chat.destination },
  ]
  config.rules = monitors.flatMap(({ network, checks }) =>
    checks.map(({ id }) => ({
      id: `${network.id}-${id}`,
      sourceGenesis: network.genesis,
      checkId: id,
      status:
        id === "account-existence-references" || id === "migration-progress"
          ? "warning"
          : "error",
      actions: [{ kind: "notify", notificationId: "ops" }],
    })),
  )
  return config
}
