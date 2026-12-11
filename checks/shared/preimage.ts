import { Blake2256 } from "@polkadot-api/substrate-bindings"
import {
  assetHubGenesis,
  collectivesGenesis,
  relayGenesis,
} from "../../src/chain/polkadot-genesis.ts"
import { toHex } from "../../src/chain/rpc.ts"
import { expect } from "../../src/invariants/expect.ts"
import { keyedStorage } from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { assetHubStorage } from "../../src/runtime/asset-hub-storage.ts"
import { frameProfile } from "./frame-check.ts"

const { Preimage, Whitelist } = assetHubStorage.entries

export const preimageIntegrity = defineProfiledCheck(
  "error",
  {
    ...frameProfile,
    chains: [relayGenesis, assetHubGenesis, collectivesGenesis],
  },
  (runtime, codecs) => {
    const bytes = keyedStorage(Preimage.PreimageFor.resolve(runtime, codecs))
    const status = keyedStorage(
      Preimage.RequestStatusFor.resolve(runtime, codecs),
    )
    return {
      data: { keys: [], mainTriePrefixes: [bytes.prefix, status.prefix] },
      build({ storage, computed }) {
        const contents = storage.map(bytes)
        const invalidBytes = contents.count(
          "preimages with incorrect lengths or hashes",
          (value, [[hash, length]]) =>
            value.length !== length || toHex(Blake2256(value)) !== hash,
        )
        const missingBytes = storage
          .map(status)
          .count(
            "preimage statuses missing stored bytes",
            (request, [hash]) => {
              const length =
                request.type === "Unrequested"
                  ? request.value.len
                  : request.value.maybe_len
              return length !== undefined && !contents.has([[hash, length]])
            },
          )
        return computed("preimage integrity", () =>
          expect({
            invalidBytes: invalidBytes.get(),
            missingBytes: missingBytes.get(),
          }).toEqual({ invalidBytes: 0, missingBytes: 0 }),
        )
      },
    }
  },
)

export const whitelistPreimageRequests = defineProfiledCheck(
  "error",
  { ...frameProfile, chains: [relayGenesis, assetHubGenesis] },
  (runtime, codecs) => {
    const calls = keyedStorage(
      Whitelist.WhitelistedCall.resolve(runtime, codecs),
    )
    const current = keyedStorage(
      Preimage.RequestStatusFor.resolve(runtime, codecs),
    )
    const legacy = keyedStorage(Preimage.StatusFor.resolve(runtime, codecs))
    return {
      data: {
        keys: [],
        mainTriePrefixes: [calls.prefix, current.prefix, legacy.prefix],
      },
      build({ storage, computed }) {
        const requestStatuses = storage.map(current)
        const unmigratedStatuses = storage.map(legacy)
        const invalid = storage
          .map(calls)
          .count("whitelisted calls without a preimage request", (_, key) => {
            const request =
              unmigratedStatuses.get(key) ?? requestStatuses.get(key)
            return request?.type !== "Requested" || request.value.count === 0
          })
        return computed("whitelisted preimage requests", () =>
          expect(invalid.get()).toEqual(0),
        )
      },
    }
  },
)
