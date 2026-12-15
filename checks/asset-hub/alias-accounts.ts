import { assetHubGenesis } from "../../src/chain/polkadot-genesis.ts"
import { expect } from "../../src/invariants/expect.ts"
import { keyedStorage } from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { assetHubStorage } from "../../src/runtime/asset-hub-storage.ts"
import { frameProfile } from "../shared/frame-check.ts"

export const aliasAccountMappings = defineProfiledCheck(
  "error",
  { ...frameProfile, chains: [assetHubGenesis] },
  (runtime, codecs) => {
    const { AccountToAlias, AliasToAccount, StaleSince } =
      assetHubStorage.entries.AliasAccounts
    const accounts = keyedStorage(AccountToAlias.resolve(runtime, codecs))
    const aliases = keyedStorage(AliasToAccount.resolve(runtime, codecs))
    const stale = keyedStorage(StaleSince.resolve(runtime, codecs))
    return {
      data: {
        keys: [],
        mainTriePrefixes: [accounts.prefix, aliases.prefix, stale.prefix],
      },
      build({ storage, computed }) {
        const byAccount = storage.map(accounts)
        const byAlias = storage.map(aliases)
        // Re-proving a membership can change ring and revision without changing either key.
        const wrongAccounts = byAccount.count(
          "account aliases without a matching owner",
          ({ collection, ca }, [owner]) =>
            byAlias.get([collection, ca]) !== owner,
        )
        const wrongAliases = byAlias.count(
          "alias owners without a matching contextual alias",
          (owner, key) => {
            const info = byAccount.get([owner])
            return (
              !info ||
              aliases.encode([info.collection, info.ca]) !== aliases.encode(key)
            )
          },
        )
        const orphanedStamps = storage
          .map(stale)
          .count(
            "stale stamps without a retained mapping",
            (_, key) => !byAccount.get(key),
          )
        return computed("alias account mappings", () =>
          expect({
            accounts: wrongAccounts.get(),
            aliases: wrongAliases.get(),
            stamps: orphanedStamps.get(),
          }).toEqual({ accounts: 0, aliases: 0, stamps: 0 }),
        )
      },
    }
  },
)
