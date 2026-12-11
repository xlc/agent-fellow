import { coretime } from "../../.papi/descriptors/dist/index.js"
import {
  collectivesGenesis,
  coretimeGenesis,
  peopleGenesis,
} from "../../src/chain/polkadot-genesis.ts"
import { expect } from "../../src/invariants/expect.ts"
import { storageFor } from "../../src/invariants/papi-storage.ts"
import { frameProfile } from "./frame-check.ts"

const check = (await storageFor(coretime)).checks({
  ...frameProfile,
  chains: [coretimeGenesis, peopleGenesis, collectivesGenesis],
})

export const parachainForwardBlockBounds = check(
  "error",
  ({ AccumulateForward, ParachainSystem }) => {
    const last = AccumulateForward.LastForwardBlock()
    const data = ParachainSystem.ValidationData()
    const height = ParachainSystem.LastRelayChainBlockNumber()
    return () =>
      expect(last() ?? 0).toBeLessThanOrEqual(
        data()?.relay_parent_number ?? height(),
      )
  },
)
