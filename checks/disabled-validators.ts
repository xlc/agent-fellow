import { polkadotCheck } from "../src/runtime/polkadot.ts"

export default polkadotCheck("disabled-validators", ({ Session }) => {
  const disabled = Session.DisabledValidators()
  const validators = Session.Validators()
  return () => {
    const size = validators().length
    let previous = -1
    for (const index of disabled().flatMap((entry) => entry.slice(0, 1))) {
      if (index >= size)
        return {
          condition: "disabled-index-out-of-range",
          message: `Disabled validator index ${index} is outside the active set of ${size}`,
        }
      if (index <= previous)
        return {
          condition: "disabled-index-order",
          message: `Disabled validator index ${index} must be greater than ${previous}`,
        }
      previous = index
    }
  }
})
