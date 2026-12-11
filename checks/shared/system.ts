import { expect } from "../../src/monitor/index.ts"
import { frameCheck } from "./frame-check.ts"

export const accountExistenceReferences = frameCheck(
  "warning",
  ({ System }) => {
    const unreferenced = System.Account.count(
      ({ providers, sufficients, data }) => {
        const hasReference = providers > 0 || sufficients > 0
        return (
          !hasReference &&
          (data.free > 0n || data.reserved > 0n || data.frozen > 0n)
        )
      },
    )
    return () => expect(unreferenced()).toEqual(0n)
  },
)

export const accountConsumerReferences = frameCheck("error", ({ System }) => {
  const orphaned = System.Account.count(
    ({ providers, consumers }) => providers === 0 && consumers > 0,
  )
  return () => expect(orphaned()).toEqual(0n)
})
