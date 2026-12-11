import {
  assetHubGenesis,
  relayGenesis,
} from "../../src/chain/polkadot-genesis.ts"
import { expect } from "../../src/monitor/index.ts"
import { frameCheck } from "./frame-check.ts"

const profile = { chains: [assetHubGenesis, relayGenesis] } as const

export const disabledValidatorBounds = frameCheck(
  "error",
  ({ Session }) => {
    const disabled = Session.DisabledValidators()
    const validators = Session.Validators()
    return () => {
      const maximum = disabled().reduce(
        (max, [index = -1]) => Math.max(max, index),
        -1,
      )
      return expect(maximum).toBeLessThan(validators().length)
    }
  },
  profile,
)

export const disabledValidatorOrder = frameCheck(
  "error",
  ({ Session }) => {
    const disabled = Session.DisabledValidators()
    return () => {
      let previous: number | undefined
      for (const [index] of disabled()) {
        if (index === undefined) continue
        if (previous !== undefined && index <= previous)
          return expect([previous, index]).toEqual(undefined)
        previous = index
      }
      return expect(undefined).toEqual(undefined)
    }
  },
  profile,
)
