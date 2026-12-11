import { expect } from "../../src/monitor/index.ts"
import { frameCheck } from "./frame-check.ts"

export const accountExistenceReferences = frameCheck(
  {
    id: "account-existence-references",
    message:
      "System accounts with balance state have neither a provider nor a sufficient reference",
    level: "warning",
  },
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

export const accountConsumerReferences = frameCheck(
  {
    id: "account-consumer-references",
    message: "System accounts have consumers without a provider",
    level: "error",
  },
  ({ System }) => {
    const orphaned = System.Account.count(
      ({ providers, consumers }) => providers === 0 && consumers > 0,
    )
    return () => expect(orphaned()).toEqual(0n)
  },
)
