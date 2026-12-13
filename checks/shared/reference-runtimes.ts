import {
  assetHubGenesis,
  collectivesGenesis,
  coretimeGenesis,
  peopleGenesis,
  relayGenesis,
} from "../../src/chain/polkadot-genesis.ts"
import { ChainError, type Hex } from "../../src/chain/source.ts"
import type { RuntimeContext } from "../../src/invariants/definition.ts"

export const assetHubV271CodeHash: Hex =
  "0x5b9c371580ba56cbd513442d2b47008edfd90902b7912596c7ff765e5ad50ce4"
export const relayV271CodeHash: Hex =
  "0xc4ccdfaab6c20220f4a0aecaa28123370a162a66b13235cb614c80fdefa0f545"
export const collectivesV271CodeHash: Hex =
  "0x677c37ba6c04a28e4385000e6e1c2e4aa31fd6e0a4c30c9c7c69fabb503ab981"
export const peopleV271CodeHash: Hex =
  "0x6cdccc98a5b2d94a626dbd07b2279c42d859c7642fe2ee65dcdde3051e5c496d"
export const coretimeV271CodeHash: Hex =
  "0x46d7aac8153ce7e453c2ce65d150bb23c827af3e5707db23e2a3c09a6103ba79"

const polkadotV270CodeHashes: ReadonlyMap<Hex, Hex> = new Map([
  [
    assetHubGenesis,
    "0x5b3096591215e8965fcd3a1b20ebe4d982443dcc6262021bd597cdd84d4bd136",
  ],
  [
    collectivesGenesis,
    "0x94c5f0bab639b97b5b06a59bab8402309634a1d9a033f78fe29ad2c3cdaa0332",
  ],
  [
    coretimeGenesis,
    "0xb6bfe3e544de019e7a5abea2c4e9aefe62552ca188846653969a53aa46ab8dd1",
  ],
  [
    peopleGenesis,
    "0x6f96c88d96d805c540ead12493eb85e69390050f146b784eb694efbf6b9828e3",
  ],
  [
    relayGenesis,
    "0xc39acd52d281ad84224d45c78da39901dd37f2f80a9c2b85b03d0e902c6b762b",
  ],
])

export function polkadotV270CodeHash(genesis: Hex) {
  return polkadotV270CodeHashes.get(genesis)
}

export function requirePolkadotV270(
  { genesis, installed }: RuntimeContext,
  unsupportedReason: string,
) {
  if (installed.codeHash !== polkadotV270CodeHash(genesis))
    throw new ChainError("unsupported", unsupportedReason)
}
