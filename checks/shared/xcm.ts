import { relay } from "../../.papi/descriptors/dist/index.js"
import {
  assetHubGenesis,
  collectivesGenesis,
  coretimeGenesis,
  peopleGenesis,
  polkadotParachains,
  relayGenesis,
} from "../../src/chain/polkadot-genesis.ts"
import { ChainError, type Hex } from "../../src/chain/source.ts"
import { expect } from "../../src/invariants/expect.ts"
import {
  keyedStorage,
  storageFor,
  storageValue,
} from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { assetHubStorage } from "../../src/runtime/asset-hub-storage.ts"
import { frameCheck, frameProfile } from "./frame-check.ts"
import { numericFrequencies } from "./numeric-frequencies.ts"

const reviewedXcmRuntimes = new Map<Hex, Hex>([
  [
    assetHubGenesis,
    "0x5b3096591215e8965fcd3a1b20ebe4d982443dcc6262021bd597cdd84d4bd136",
  ],
  [
    collectivesGenesis,
    "0x94c5f0bab639b97b5b06a59bab8402309634a1d9a033f78fe29ad2c3cdaa0332",
  ],
  [
    coretimeGenesis,
    "0xb6bfe3e544de019e7a5abea2c4e9aefe62552ca188846653969a53aa46ab8dd1",
  ],
  [
    peopleGenesis,
    "0x6f96c88d96d805c540ead12493eb85e69390050f146b784eb694efbf6b9828e3",
  ],
  [
    relayGenesis,
    "0xc39acd52d281ad84224d45c78da39901dd37f2f80a9c2b85b03d0e902c6b762b",
  ],
])
const maximumQueryId = 0xffff_ffff_ffff_ffffn
const relayStorage = await storageFor(relay)

const reviewedProfile: typeof frameProfile = {
  ...frameProfile,
  guard(runtime, codecs) {
    if (reviewedXcmRuntimes.get(runtime.genesis) !== runtime.installed.codeHash)
      throw new ChainError(
        "unsupported",
        "XCM configuration is unreviewed for this runtime",
      )
    return frameProfile.guard(runtime, codecs)
  },
}

function xcmChecks(pallet: "PolkadotXcm" | "XcmPallet") {
  const isRelay = pallet === "XcmPallet"
  const chains = isRelay ? ([relayGenesis] as const) : polkadotParachains
  const entries = isRelay
    ? relayStorage.entries.XcmPallet
    : assetHubStorage.entries.PolkadotXcm
  const profile = { ...frameProfile, chains }
  const xcmQueries = defineProfiledCheck(
    "error",
    profile,
    (runtime, codecs) => {
      const counter = storageValue(
        entries.QueryCounter.resolve(runtime, codecs),
      )
      const queries = keyedStorage(entries.Queries.resolve(runtime, codecs))
      return {
        data: { keys: [counter.address], mainTriePrefixes: [queries.prefix] },
        build({ storage, computed }) {
          const next = storage.value(counter)
          const ids = numericFrequencies(
            storage.map(queries),
            "greatest allocated XCM query ID",
            (_, [id]) => id,
          )
          return computed("allocated XCM query IDs", () => {
            const { maximum } = ids.get()
            const count = next.get() ?? 0n
            // Saturating allocation can use u64::MAX without advancing the counter.
            return expect(
              maximum === undefined ||
                maximum < count ||
                count === maximumQueryId,
            ).toEqual(true)
          })
        },
      }
    },
  )
  const xcmAssetTraps = defineProfiledCheck(
    "error",
    profile,
    (runtime, codecs) => {
      const traps = entries.AssetTraps.resolve(runtime, codecs)
      const prefix = traps.prefix()
      return {
        data: { keys: [], mainTriePrefixes: [prefix] },
        build({ storage, computed }) {
          const zeroTraps = storage.sumValues(
            "empty XCM asset traps",
            { childTrie: null, prefix },
            (raw) => (traps.decode(raw) === 0 ? 1n : 0n),
          )
          return computed("positive XCM asset traps", () =>
            expect(zeroTraps.get()).toEqual(0n),
          )
        },
      }
    },
  )
  const xcmVersionKeys = defineProfiledCheck(
    "error",
    {
      ...profile,
      guard(runtime, codecs) {
        const frame = reviewedProfile.guard(runtime, codecs)
        const migration = storageValue(
          entries.CurrentMigration.resolve(runtime, codecs),
        )
        return {
          controls: {
            keys: [...frame.controls.keys, migration.address],
            mainTriePrefixes: frame.controls.mainTriePrefixes,
          },
          select(context) {
            const decision = frame.select(context)
            if (decision.kind !== "ready") return decision
            if (context.storage.value(migration).get() === undefined)
              return decision
            return {
              kind: "deferred",
              migrationId: "xcm-version-migration",
              reason: "XCM storage version migration is in progress",
              observation: decision.observation,
            }
          },
        }
      },
    },
    (runtime, codecs) => {
      const version = codecs.u32Constant(
        runtime.installed,
        pallet,
        "AdvertisedXcmVersion",
      )
      const supported = keyedStorage(
        entries.SupportedVersion.resolve(runtime, codecs),
      )
      const notifiers = keyedStorage(
        entries.VersionNotifiers.resolve(runtime, codecs),
      )
      const targets = keyedStorage(
        entries.VersionNotifyTargets.resolve(runtime, codecs),
      )
      return {
        data: {
          keys: [],
          mainTriePrefixes: [
            supported.prefix,
            notifiers.prefix,
            targets.prefix,
          ],
        },
        build({ storage, computed }) {
          const wrongVersion = (
            _: unknown,
            [stored]: readonly [number, unknown],
          ) => stored !== version
          const oldSupported = storage
            .map(supported)
            .count("noncurrent XCM supported versions", wrongVersion)
          const oldNotifiers = storage
            .map(notifiers)
            .count("noncurrent XCM version notifiers", wrongVersion)
          const oldTargets = storage
            .map(targets)
            .count("noncurrent XCM notification targets", wrongVersion)
          return computed("current XCM version keys", () =>
            expect({
              supportedVersions: oldSupported.get(),
              notifiers: oldNotifiers.get(),
              targets: oldTargets.get(),
            }).toEqual({ supportedVersions: 0, notifiers: 0, targets: 0 }),
          )
        },
      }
    },
  )
  return { xcmQueries, xcmAssetTraps, xcmVersionKeys }
}

export const xcmAuthorizedAliases = frameCheck(
  "error",
  ({ PolkadotXcm }) => {
    const oversized = PolkadotXcm.AuthorizedAliases.count(
      ({ aliasers }) => aliasers.length > 10,
    )
    return () => expect(oversized()).toEqual(0n)
  },
  { ...reviewedProfile, chains: polkadotParachains },
)

export const xcmBridgeFeeFactor = frameCheck(
  "error",
  ({ ToKusamaXcmRouter }) => {
    const bridge = ToKusamaXcmRouter.Bridge()
    // The minimum is one in the pallet's FixedU128 representation.
    return () =>
      expect(10n ** 18n).toBeLessThanOrEqual(bridge().delivery_fee_factor)
  },
  { ...reviewedProfile, chains: [assetHubGenesis] },
)
export const parachainXcm = xcmChecks("PolkadotXcm")
export const relayXcm = xcmChecks("XcmPallet")
