import { keyedStorage } from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { expect } from "../../src/monitor/index.ts"
import { assetHubStorage } from "../../src/runtime/asset-hub-storage.ts"
import { frameCheck, frameProfile } from "./frame-check.ts"

const sampleLimit = 5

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

export const accountConsumerReferences = defineProfiledCheck(
  "error",
  frameProfile,
  (runtime, codecs) => {
    const { childTrie, prefix, codec, decodeKey } = keyedStorage(
      assetHubStorage.entries.System.Account.resolve(runtime, codecs),
    )
    return {
      data: { keys: [], mainTriePrefixes: [prefix] },
      build({ storage, computed }) {
        // Decode the account ID only for rows that violate the check.
        const violations = storage.groupSums(
          "accounts with consumers and no providers",
          { childTrie, prefix, codec, decodeKey: (key) => key },
          ({ providers, consumers }, key) => {
            if (providers !== 0 || consumers === 0) return null
            const [account] = decodeKey(key)
            return [account, [BigInt(consumers)]]
          },
        )
        return computed("account consumer references", () => {
          const count = violations.size
          return expect(BigInt(count)).toEqual(0n, () => ({
            details: {
              count,
              accounts: Array.from(
                Iterator.from(violations.keys()).take(sampleLimit),
                (account) => ({
                  account,
                  providers: 0,
                  consumers: Number(violations.get(account)[0]),
                }),
              ),
              truncated: count > sampleLimit,
            },
          }))
        })
      },
    }
  },
)
