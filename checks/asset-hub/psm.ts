import { AccountId, Blake2256 } from "@polkadot-api/substrate-bindings"
import { assetHubGenesis } from "../../src/chain/polkadot-genesis.ts"
import { bytes, fromHex } from "../../src/chain/rpc.ts"
import type { Hex } from "../../src/chain/source.ts"
import { expect } from "../../src/invariants/expect.ts"
import { keyedStorage } from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { assetHubStorage } from "../../src/runtime/asset-hub-storage.ts"
import { frameProfile } from "../shared/frame-check.ts"
import { requirePolkadotV270 } from "../shared/reference-runtimes.ts"

const { entries } = assetHubStorage
type AssetLocation = Parameters<
  ReturnType<typeof entries.Psm.Psm.resolve>["key"]
>[0]
const trustBackedAssetsPallet = 50
const maximumBalance = (1n << 128n) - 1n
const accountId = AccountId(0)

function trustBackedAsset(location: AssetLocation) {
  const { parents, interior } = location
  if (parents !== 0 || interior.type === "Here" || interior.type === "X1")
    return undefined
  const [prefix, id] = interior.value
  if (
    prefix?.type !== "PalletInstance" ||
    prefix.value !== trustBackedAssetsPallet
  )
    return undefined
  return id?.type === "GeneralIndex" && id.value <= 0xffff_ffffn
    ? Number(id.value)
    : undefined
}

function requiredReserve(
  debt: bigint,
  internalDecimals: number,
  externalDecimals: number,
) {
  const difference = externalDecimals - internalDecimals
  if (Math.abs(difference) > 38)
    throw new Error("PSM decimal factor exceeds u128")
  const factor = 10n ** BigInt(Math.abs(difference))
  const reserve = difference < 0 ? debt / factor : debt * factor
  if (reserve > maximumBalance)
    throw new Error("PSM reserve amount exceeds u128")
  return reserve
}

function reserveAccount(palletId: Uint8Array, instanceKey: Hex) {
  // The pinned Psm key appends the SCALE location after the prefix and Blake2_128 hash.
  const encodedLocation = fromHex(instanceKey).subarray(48)
  return accountId.dec(
    Blake2256(Buffer.concat([Buffer.from("modl"), palletId, encodedLocation])),
  )
}

export const psmIntegrity = defineProfiledCheck(
  "error",
  { ...frameProfile, chains: [assetHubGenesis] },
  (runtime, codecs) => {
    requirePolkadotV270(
      assetHubGenesis,
      runtime.installed.codeHash,
      "PSM reserve and asset routing are unreviewed for this runtime",
    )
    const palletId = codecs.constant(
      runtime.installed,
      "Psm",
      "PalletId",
      (raw) => {
        const value = fromHex(bytes(raw))
        if (value.length !== 8) throw new Error("Invalid PSM pallet ID")
        return value
      },
    )
    const { Psm, ExternalAssets, PsmDebt } = entries.Psm
    const instances = keyedStorage(Psm.resolve(runtime, codecs))
    const externals = keyedStorage<
      [AssetLocation, AssetLocation],
      { decimals: number }
    >(ExternalAssets.resolve(runtime, codecs))
    const debts = keyedStorage<[AssetLocation, AssetLocation], bigint>(
      PsmDebt.resolve(runtime, codecs),
    )
    const localAccounts = keyedStorage(
      entries.Assets.Account.resolve(runtime, codecs),
    )
    const foreignAccounts = keyedStorage(
      entries.ForeignAssets.Account.resolve(runtime, codecs),
    )
    return {
      data: {
        keys: [],
        mainTriePrefixes: [
          instances.prefix,
          externals.prefix,
          debts.prefix,
          localAccounts.prefix,
          foreignAccounts.prefix,
        ],
      },
      build({ storage, computed }) {
        const registered = storage.map(instances)
        const markets = storage.map(externals)
        const claims = storage.map(debts)
        const local = storage.map(localAccounts)
        const foreign = storage.map(foreignAccounts)
        const reserves = registered.map(
          "PSM reserve accounts",
          (instance, key) => ({
            owner: reserveAccount(palletId, instances.encode(key)),
            decimals: instance.internal_decimals,
          }),
        )
        const externalCounts = storage.groupSums(
          "PSM external assets by instance",
          externals,
          (_, [internal]) => [instances.encode([internal]), [1n]],
        )
        const wrongCounts = registered.count(
          "PSM instances with incorrect external asset counts",
          ({ external_count }, key) =>
            BigInt(external_count) !==
            (externalCounts.get(instances.encode(key))[0] ?? 0n),
        )
        const orphanDebt = claims.count(
          "PSM debt without an approved asset and instance",
          (_, key) => !registered.has([key[0]]) || !markets.has(key),
        )
        const uncoveredReserves = computed("PSM reserve coverage", () => {
          // Multiple external locations can spend from the same asset account.
          const obligations = new Map<
            Hex,
            { required: bigint; balance: bigint }
          >()
          let uncovered = 0
          for (const [key, { decimals }] of markets.entries()) {
            const [internal, external] = key
            const reserve = reserves.get([internal])
            if (!reserve) {
              uncovered++
              continue
            }
            const required = requiredReserve(
              claims.get(key) ?? 0n,
              reserve.decimals,
              decimals,
            )
            if (required === 0n) continue
            const assetId = trustBackedAsset(external)
            const [account, balance] =
              assetId === undefined
                ? [
                    foreignAccounts.encode([external, reserve.owner]),
                    foreign.get([external, reserve.owner])?.balance,
                  ]
                : [
                    localAccounts.encode([assetId, reserve.owner]),
                    local.get([assetId, reserve.owner])?.balance,
                  ]
            const existing = obligations.get(account)
            if (existing) existing.required += required
            else obligations.set(account, { required, balance: balance ?? 0n })
          }
          for (const { required, balance } of obligations.values())
            if (balance < required) uncovered++
          return uncovered
        })
        return computed("PSM integrity", () =>
          expect({
            mismatchedExternalCounts: wrongCounts.get(),
            unapprovedDebtEntries: orphanDebt.get(),
            uncoveredReserves: uncoveredReserves.get(),
          }).toEqual({
            mismatchedExternalCounts: 0,
            unapprovedDebtEntries: 0,
            uncoveredReserves: 0,
          }),
        )
      },
    }
  },
)
