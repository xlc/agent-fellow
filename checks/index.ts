import {
  assetHubGenesis,
  collectivesGenesis,
  coretimeGenesis,
  peopleGenesis,
  relayGenesis,
} from "../src/chain/polkadot-genesis.ts"
import type { Hex } from "../src/chain/source.ts"
import type { InvariantDefinition } from "../src/invariants/definition.ts"
import assetHub from "./asset-hub/index.ts"
import collectives from "./collectives/index.ts"
import coretime from "./coretime/index.ts"
import people from "./people/index.ts"
import relay from "./relay/index.ts"

type CheckGroup = readonly InvariantDefinition[]

export const checksByGenesis: ReadonlyMap<Hex, CheckGroup> = new Map<
  Hex,
  CheckGroup
>([
  [assetHubGenesis, assetHub],
  [collectivesGenesis, collectives],
  [coretimeGenesis, coretime],
  [peopleGenesis, people],
  [relayGenesis, relay],
])
