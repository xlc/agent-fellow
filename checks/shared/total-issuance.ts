import { polkadotChains } from "../../src/chain/polkadot-genesis.ts"
import { expect } from "../../src/monitor/index.ts"
import { frameCheck } from "./frame-check.ts"

const toleranceDot = 1000n
const tolerancePlancks = toleranceDot * 10n ** 10n

export function evaluateIssuance(reported: bigint, accounted: bigint) {
  const difference = reported - accounted
  const absolute = difference < 0n ? -difference : difference
  return expect(absolute).toBeLessThan(tolerancePlancks, () => ({
    details: {
      reportedPlancks: String(reported),
      accountedPlancks: String(accounted),
      signedDifferencePlancks: String(difference),
      tolerancePlancks: String(tolerancePlancks),
    },
  }))
}

export const totalIssuance = frameCheck(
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
  { chains: polkadotChains, revision: "2" },
)
