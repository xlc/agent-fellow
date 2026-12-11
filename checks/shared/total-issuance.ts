import { polkadotChains } from "../../src/chain/polkadot-genesis.ts"
import { expect } from "../../src/monitor/index.ts"
import type { JsonValue } from "../../src/types.ts"
import { frameCheck } from "./frame-check.ts"

const dotDecimals = 10
const plancksPerDot = 10n ** BigInt(dotDecimals)

function readTolerancePlancks(settings: JsonValue | undefined) {
  const toleranceDot =
    settings && typeof settings === "object" && "toleranceDot" in settings
      ? settings.toleranceDot
      : undefined
  if (
    typeof toleranceDot !== "string" ||
    !/^\d+(?:\.\d{1,10})?$/.test(toleranceDot)
  )
    throw new Error(
      "Set settings.toleranceDot to a nonnegative DOT decimal string",
    )
  const [whole = "0", fraction = ""] = toleranceDot.split(".")
  return (
    BigInt(whole) * plancksPerDot + BigInt(fraction.padEnd(dotDecimals, "0"))
  )
}

export function evaluateIssuance(
  reported: bigint,
  accounted: bigint,
  tolerancePlancks: bigint,
) {
  const difference = reported - accounted
  const absolute = difference < 0n ? -difference : difference
  return expect(absolute).toBeLessThanOrEqual(tolerancePlancks, () => ({
    details: {
      reportedPlancks: String(reported),
      accountedPlancks: String(accounted),
      signedDifferencePlancks: String(difference),
      tolerancePlancks: String(tolerancePlancks),
    },
  }))
}

export const totalIssuance = frameCheck(
  "error",
  ({ Balances, System }) => {
    const reported = Balances.TotalIssuance()
    const accounted = System.Account.sum(
      ({ data }) => data.free + data.reserved,
    )
    return (settings) => {
      const tolerance = readTolerancePlancks(settings())
      return evaluateIssuance(reported(), accounted(), tolerance)
    }
  },
  { chains: polkadotChains, revision: "3" },
)
