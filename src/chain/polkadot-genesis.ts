export const assetHubGenesis =
  "0x68d56f15f85d3136970ec16946040bc1752654e906147f7e43e9d539d7c3de2f"
export const relayGenesis =
  "0x91b171bb158e2d3848fa23a9f1c25182fb8e20313b2c1eb49219da7a70ce90c3"
export const peopleGenesis =
  "0x67fa177a097bfa18f77ea95ab56e9bcdfeb0e5b8a40e46298bb93e16b6fc5008"
export const coretimeGenesis =
  "0xefb56e30d9b4a24099f88820987d0f45fb645992416535d87650d98e00f46fc4"
export const collectivesGenesis =
  "0x46ee89aa2eedd13e988962630ec9fb7565964cf5023bb351f2b6b25c1b68b0b2"

export const polkadotParachains = [
  assetHubGenesis,
  peopleGenesis,
  coretimeGenesis,
  collectivesGenesis,
] as const

export const polkadotChains = [relayGenesis, ...polkadotParachains] as const
