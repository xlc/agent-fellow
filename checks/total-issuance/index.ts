import { expect } from "../../src/monitor/index.ts"
import { polkadotCheck } from "../../src/runtime/polkadot.ts"

const toleranceDot = 1000n
const tolerancePlancks = toleranceDot * 10n ** 10n

export function evaluateIssuance(reported: bigint, accounted: bigint) {
  const difference = reported - accounted
  const absolute = difference < 0n ? -difference : difference
  return expect(absolute).toBeLessThan(tolerancePlancks, () => ({
    condition: difference > 0n ? "issuance-excess" : "issuance-shortfall",
    details: {
      reportedPlancks: String(reported),
      accountedPlancks: String(accounted),
      signedDifferencePlancks: String(difference),
      tolerancePlancks: String(tolerancePlancks),
    },
  }))
}

export const totalIssuance = polkadotCheck(
  {
    id: "total-issuance",
    message: `Native issuance and account balances differ by at least ${toleranceDot} DOT (values in plancks)`,
    level: "error",
  },
  ({ Balances, System }) => {
    const reported = Balances.TotalIssuance()
    const accounted = System.Account.sum(
      ({ data }) => data.free + data.reserved,
    )
    return () => evaluateIssuance(reported(), accounted())
  },
  { revision: "2" },
)

export default [totalIssuance]
