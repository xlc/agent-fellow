import { polkadotIssuanceCheck } from "../../src/runtime/polkadot.ts"

const toleranceDot = 1000n
const tolerancePlancks = toleranceDot * 10n ** 10n

export function evaluateIssuance(reported: bigint, accounted: bigint) {
  const difference = reported - accounted
  if (difference > -tolerancePlancks && difference < tolerancePlancks) return
  return {
    condition: difference > 0n ? "issuance-excess" : "issuance-shortfall",
    message: `Native DOT issuance minus account balances is ${difference} plancks (limit ${toleranceDot} DOT)`,
    details: {
      reportedPlancks: String(reported),
      accountedPlancks: String(accounted),
      signedDifferencePlancks: String(difference),
      tolerancePlancks: String(tolerancePlancks),
    },
  }
}

export default polkadotIssuanceCheck(
  "total-issuance",
  ({ Balances, System }) => {
    const reported = Balances.TotalIssuance()
    const accounted = System.Account.sum(
      ({ data }) => data.free + data.reserved,
    )
    return () => evaluateIssuance(reported(), accounted())
  },
  { revision: "2" },
)
