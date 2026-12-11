import { assetHubGenesis, relayGenesis } from "../src/chain/polkadot-genesis.ts"
import { expect } from "../src/monitor/index.ts"
import { polkadotCheck } from "../src/runtime/polkadot.ts"

const profile = { chains: [assetHubGenesis, relayGenesis] } as const

function indices(entries: readonly (readonly number[])[]) {
  return entries.flatMap((entry) => entry.slice(0, 1))
}

export const disabledValidatorBounds = polkadotCheck(
  {
    id: "disabled-validator-bounds",
    message: "A disabled validator index is outside the active set",
    level: "error",
  },
  ({ Session }) => {
    const disabled = Session.DisabledValidators()
    const validators = Session.Validators()
    return () => {
      const maximum = indices(disabled()).reduce(
        (max, index) => Math.max(max, index),
        -1,
      )
      return expect(maximum).toBeLessThan(validators().length, {
        condition: "disabled-index-out-of-range",
      })
    }
  },
  profile,
)

export const disabledValidatorOrder = polkadotCheck(
  {
    id: "disabled-validator-order",
    message: "Disabled validator indices are out of strict order",
    level: "error",
  },
  ({ Session }) => {
    const disabled = Session.DisabledValidators()
    return () => {
      const list = indices(disabled())
      const invalid = list.findIndex(
        (index, at) => index <= (list[at - 1] ?? -1),
      )
      const pair =
        invalid < 0 ? undefined : list.slice(invalid - 1, invalid + 1)
      return expect(pair).toEqual(undefined, {
        condition: "disabled-index-order",
      })
    }
  },
  profile,
)

export default [disabledValidatorBounds, disabledValidatorOrder]
