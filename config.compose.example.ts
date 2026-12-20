import {
  polkadotMonitoringConfig,
  polkadotNetworks,
} from "./src/operator/polkadot-config.ts"

const externalRpc = polkadotNetworks.some(
  ({ rpcEnv }) => process.env[rpcEnv] !== undefined,
)

export default polkadotMonitoringConfig({
  endpoints: externalRpc
    ? Object.fromEntries(
        polkadotNetworks.map(({ id, rpcEnv }) => [id, { rpcEnv }]),
      )
    : undefined,
})
