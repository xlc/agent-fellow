import { relay } from "../../.papi/descriptors/dist/index.js"
import {
  polkadotParachains,
  relayGenesis,
} from "../../src/chain/polkadot-genesis.ts"
import { bytes, fromHex, toHex } from "../../src/chain/rpc.ts"
import type { Hex } from "../../src/chain/source.ts"
import { expect } from "../../src/invariants/expect.ts"
import {
  keyedStorage,
  type StorageEntry,
  storageFor,
} from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { assetHubStorage } from "../../src/runtime/asset-hub-storage.ts"
import { frameProfile } from "./frame-check.ts"

const relaySession = (await storageFor(relay)).entries.Session
const paraSession = assetHubStorage.entries.Session
type KeyReference = [Hex, Uint8Array]

function keyReference(type: string, key: string): KeyReference {
  return [toHex(Buffer.from(type)), fromHex(bytes(key))]
}

function sessionKeys<T>(
  chains: readonly [Hex, ...Hex[]],
  nextKeys: StorageEntry<[string], T>,
  references: (keys: T) => readonly KeyReference[],
) {
  return defineProfiledCheck(
    "error",
    { ...frameProfile, chains },
    (runtime, codecs) => {
      const keys = keyedStorage(nextKeys.resolve(runtime, codecs))
      const owners = keyedStorage(paraSession.KeyOwner.resolve(runtime, codecs))
      return {
        data: { keys: [], mainTriePrefixes: [keys.prefix, owners.prefix] },
        build({ storage, computed }) {
          const ownerIndex = storage.map(owners)
          const bundles = storage
            .map(keys)
            .map(
              "session key references per validator",
              (bundle) =>
                new Map(
                  references(bundle).map((key) => [owners.encode([key]), key]),
                ),
            )
          const missing = bundles.count(
            "validator key bundles with missing or mismatched owners",
            (expected, [validator]) => {
              for (const key of expected.values()) {
                if (ownerIndex.get([key]) !== validator) return true
              }
              return false
            },
          )
          const unregistered = ownerIndex.count(
            "session key owner entries without a corresponding bundle key",
            (validator, key) =>
              !bundles.get([validator])?.has(owners.encode(key)),
          )
          return computed("session key ownership", () =>
            expect({
              bundlesWithWrongOwners: missing.get(),
              orphanedOwnerEntries: unregistered.get(),
            }).toEqual({ bundlesWithWrongOwners: 0, orphanedOwnerEntries: 0 }),
          )
        },
      }
    },
  )
}

export const parachainSessionKeys = sessionKeys(
  polkadotParachains,
  paraSession.NextKeys,
  (aura) => [keyReference("aura", aura)],
)

export const relaySessionKeys = sessionKeys(
  [relayGenesis],
  relaySession.NextKeys,
  (keys) => [
    keyReference("gran", keys.grandpa),
    keyReference("babe", keys.babe),
    keyReference("para", keys.para_validator),
    keyReference("asgn", keys.para_assignment),
    keyReference("audi", keys.authority_discovery),
    keyReference("beef", keys.beefy),
  ],
)
