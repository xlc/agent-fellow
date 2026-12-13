import { relay } from "../../.papi/descriptors/dist/index.js"
import type { StorageCodecs } from "../../src/chain/codecs.ts"
import {
  assetHubGenesis,
  peopleGenesis,
  polkadotParachains,
  relayGenesis,
} from "../../src/chain/polkadot-genesis.ts"
import { bytes, fromHex, toHex } from "../../src/chain/rpc.ts"
import { ChainError, type Hex } from "../../src/chain/source.ts"
import type { RuntimeContext } from "../../src/invariants/definition.ts"
import { expect } from "../../src/invariants/expect.ts"
import {
  keyedStorage,
  type StorageEntry,
  storageFor,
} from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { assetHubStorage } from "../../src/runtime/asset-hub-storage.ts"
import { frameProfile } from "./frame-check.ts"
import {
  assetHubV271CodeHash,
  peopleV271CodeHash,
} from "./reference-runtimes.ts"

const relaySession = (await storageFor(relay)).entries.Session
const paraSession = assetHubStorage.entries.Session
type KeyReference = [Hex, Uint8Array]
type AuthorityDiscoveryKeys = { aura: Hex; authority_discovery: Hex }
type AuthorityDiscoverySessionValues = {
  NextKeys: AuthorityDiscoveryKeys
  QueuedKeys: readonly [string, AuthorityDiscoveryKeys][]
}

const authorityDiscoveryLayouts = {
  NextKeys:
    "0x4bdb17364caeb537967640a92238e6d94ff909c6866a4bdda0f0e63c87083a23",
  QueuedKeys:
    "0x80b5a3707a48ffdcf629b5682a0702c47347c0dd27126f4a300c9850ac3adbc9",
}

export function resolveAuthorityDiscoverySessionEntry<
  Entry extends keyof AuthorityDiscoverySessionValues,
>(runtime: RuntimeContext, codecs: StorageCodecs, entry: Entry) {
  const { genesis, installed } = runtime
  const supported =
    (genesis === assetHubGenesis &&
      installed.codeHash === assetHubV271CodeHash) ||
    (genesis === peopleGenesis && installed.codeHash === peopleV271CodeHash)
  if (!supported) return undefined
  const codec = codecs.get(installed, "Session", entry)
  if (codec.layout !== authorityDiscoveryLayouts[entry])
    throw new ChainError(
      "unsupported",
      `Unknown authority discovery Session.${entry} layout`,
    )
  return {
    ...codec,
    decode: (raw: Uint8Array) =>
      codec.decode(raw) as AuthorityDiscoverySessionValues[Entry],
  }
}

function keyReference(type: string, key: string): KeyReference {
  return [toHex(Buffer.from(type)), fromHex(bytes(key))]
}

function sessionKeys<T>(
  chains: readonly [Hex, ...Hex[]],
  resolveNextKeys: StorageEntry<[string], T>["resolve"],
  references: (keys: T) => readonly KeyReference[],
) {
  return defineProfiledCheck(
    "error",
    { ...frameProfile, chains },
    (runtime, codecs) => {
      const keys = keyedStorage(resolveNextKeys(runtime, codecs))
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

export const parachainSessionKeys = sessionKeys<
  string | AuthorityDiscoveryKeys
>(
  polkadotParachains,
  (runtime, codecs) =>
    resolveAuthorityDiscoverySessionEntry(runtime, codecs, "NextKeys") ??
    paraSession.NextKeys.resolve(runtime, codecs),
  (keys) =>
    typeof keys === "string"
      ? [keyReference("aura", keys)]
      : [
          keyReference("aura", keys.aura),
          keyReference("audi", keys.authority_discovery),
        ],
)

export const relaySessionKeys = sessionKeys(
  [relayGenesis],
  relaySession.NextKeys.resolve,
  (keys) => [
    keyReference("gran", keys.grandpa),
    keyReference("babe", keys.babe),
    keyReference("para", keys.para_validator),
    keyReference("asgn", keys.para_assignment),
    keyReference("audi", keys.authority_discovery),
    keyReference("beef", keys.beefy),
  ],
)
