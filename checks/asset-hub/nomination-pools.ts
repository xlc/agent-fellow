import { AccountId } from "@polkadot-api/substrate-bindings"
import { assetHubGenesis } from "../../src/chain/polkadot-genesis.ts"
import { bytes, fromHex } from "../../src/chain/rpc.ts"
import { expect } from "../../src/invariants/expect.ts"
import {
  keyedStorage,
  storageValue,
} from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { assetHubStorage } from "../../src/runtime/asset-hub-storage.ts"
import { frameProfile } from "../shared/frame-check.ts"

const accountId = AccountId(0)
const { entries } = assetHubStorage

function bondedPoolAccount(palletId: Uint8Array, poolId: number) {
  const encoded = Buffer.alloc(32)
  encoded.write("modl", 0, "ascii")
  encoded.set(palletId, 4)
  // SCALE encodes AccountType::Bonded as zero, followed by the little-endian pool ID.
  encoded.writeUInt32LE(poolId, 13)
  return accountId.dec(encoded)
}

export const nominationPoolsIntegrity = defineProfiledCheck(
  "error",
  { ...frameProfile, chains: [assetHubGenesis] },
  (runtime, codecs) => {
    const palletId = codecs.constant(
      runtime.installed,
      "NominationPools",
      "PalletId",
      (value) => {
        const id = fromHex(bytes(value))
        if (id.length !== 8)
          throw new Error("Invalid nomination pools pallet ID")
        return id
      },
    )
    const { BondedPools, PoolMembers, ReversePoolIdLookup, TotalValueLocked } =
      entries.NominationPools
    const pools = keyedStorage(BondedPools.resolve(runtime, codecs))
    const members = keyedStorage(PoolMembers.resolve(runtime, codecs))
    const reverse = keyedStorage(ReversePoolIdLookup.resolve(runtime, codecs))
    const total = storageValue(TotalValueLocked.resolve(runtime, codecs))
    const bonds = keyedStorage(entries.Staking.Bonded.resolve(runtime, codecs))
    const ledgers = keyedStorage(
      entries.Staking.Ledger.resolve(runtime, codecs),
    )
    return {
      data: {
        keys: [total.address],
        mainTriePrefixes: [
          pools.prefix,
          members.prefix,
          reverse.prefix,
          bonds.prefix,
          ledgers.prefix,
        ],
      },
      build({ storage, computed }) {
        const stored = storage.value(total)
        const bonded = storage.map(bonds)
        const stakeLedger = storage.map(ledgers)
        const poolRows = storage.map(pools)
        const lookup = storage.map(reverse)
        const memberTotals = storage.groupSums(
          "nomination pool members by pool",
          members,
          ({ pool_id }) => [pools.encode([pool_id]), [1n]],
        )
        const wrongMemberCounts = poolRows.count(
          "nomination pool member count mismatches",
          ({ member_counter }, key) =>
            BigInt(member_counter) !==
            (memberTotals.get(pools.encode(key))[0] ?? 0n),
        )
        const orphanedMembers = storage
          .map(members)
          .count(
            "nomination pool members without an existing pool",
            ({ pool_id }) => !poolRows.has([pool_id]),
          )
        const accountFor = (pool: number) => bondedPoolAccount(palletId, pool)
        const missingLookup = poolRows.count(
          "nomination pools missing their reverse lookup",
          (_, [id]) => lookup.get([accountFor(id)]) !== id,
        )
        const wrongLookup = lookup.count(
          "reverse lookups with an incorrect pool account",
          (id, [account]) => !poolRows.has([id]) || accountFor(id) !== account,
        )
        const locked = poolRows.sum(
          "total stake of nomination pool bonded accounts",
          (_, [id]) => {
            const account = accountFor(id)
            const controller = bonded.get([account])
            if (controller === undefined) return 0n
            const ledger = stakeLedger.get([controller])
            return ledger?.stash === account ? ledger.total : 0n
          },
        )
        return computed("nomination pool integrity", () =>
          expect({
            totalLocked: stored.get() ?? 0n,
            wrongMemberCounts: wrongMemberCounts.get(),
            orphanedMembers: orphanedMembers.get(),
            missingReverseLookup: missingLookup.get(),
            wrongReverseLookup: wrongLookup.get(),
          }).toEqual({
            totalLocked: locked.get(),
            wrongMemberCounts: 0,
            orphanedMembers: 0,
            missingReverseLookup: 0,
            wrongReverseLookup: 0,
          }),
        )
      },
    }
  },
)
