import { AccountId, Keccak256 } from "@polkadot-api/substrate-bindings"
import { assetHubGenesis } from "../../src/chain/polkadot-genesis.ts"
import { bytes, toHex } from "../../src/chain/rpc.ts"
import { ChainError } from "../../src/chain/source.ts"
import type { RuntimeContext } from "../../src/invariants/definition.ts"
import { expect } from "../../src/invariants/expect.ts"
import { keyedStorage } from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { assetHubStorage } from "../../src/runtime/asset-hub-storage.ts"
import { frameProfile } from "../shared/frame-check.ts"

const { Revive } = assetHubStorage.entries
const profile = { ...frameProfile, chains: [assetHubGenesis] as const }
const zeroHash = toHex(new Uint8Array(32))
const accountId = AccountId(0)

function requireReviveRuntime(runtime: RuntimeContext) {
  if (
    runtime.installed.codeHash !==
    "0x5b3096591215e8965fcd3a1b20ebe4d982443dcc6262021bd597cdd84d4bd136"
  )
    throw new ChainError(
      "unsupported",
      "Revive semantics are unreviewed for this runtime",
    )
}

export const reviveCodeIntegrity = defineProfiledCheck(
  "error",
  profile,
  (runtime, codecs) => {
    requireReviveRuntime(runtime)
    const code = keyedStorage(Revive.PristineCode.resolve(runtime, codecs))
    const info = keyedStorage(Revive.CodeInfoOf.resolve(runtime, codecs))
    const accounts = keyedStorage(Revive.AccountInfoOf.resolve(runtime, codecs))
    return {
      data: {
        keys: [],
        mainTriePrefixes: [code.prefix, info.prefix, accounts.prefix],
      },
      build({ storage, computed }) {
        const codeRows = storage.map(code)
        const metadata = storage.map(info)
        const badHashes = codeRows.count(
          "Revive bytecode with incorrect hashes",
          (value, [hash]) => toHex(Keccak256(value)) !== hash,
        )
        const withoutMetadata = codeRows.count(
          "Revive bytecode without metadata",
          (_, key) => !metadata.has(key),
        )
        const withoutCode = metadata.count(
          "Revive metadata without bytecode",
          (_, key) => !codeRows.has(key),
        )
        const references = storage.groupSums(
          "Revive code references",
          accounts,
          ({ account_type: account }) => {
            const hash =
              account.type === "Contract"
                ? account.value.code_hash
                : account.type === "DelegatedEOA"
                  ? account.value.contract_info.code_hash
                  : zeroHash
            return [bytes(hash), [hash === zeroHash ? 0n : 1n]]
          },
        )
        const badCounts = metadata.count(
          "Revive metadata with incorrect reference counts",
          ({ refcount }, [hash]) =>
            hash !== zeroHash &&
            refcount !== (references.get(bytes(hash))[0] ?? 0n),
        )
        const unmatchedReferences = computed(
          "Revive hashes without metadata",
          () => {
            let count = 0
            for (const hash of references.keys())
              if (!metadata.has([hash])) count++
            return count
          },
        )
        return computed("Revive code integrity", () =>
          expect({
            badHashes: badHashes.get(),
            codeWithoutMetadata: withoutMetadata.get(),
            metadataWithoutCode: withoutCode.get(),
            incorrectRefcounts: badCounts.get(),
            referencedHashesWithoutMetadata: unmatchedReferences.get(),
          }).toEqual({
            badHashes: 0,
            codeWithoutMetadata: 0,
            metadataWithoutCode: 0,
            incorrectRefcounts: 0,
            referencedHashesWithoutMetadata: 0,
          }),
        )
      },
    }
  },
)

export const reviveAccountMappings = defineProfiledCheck(
  "error",
  profile,
  (runtime, codecs) => {
    requireReviveRuntime(runtime)
    const originals = keyedStorage(
      Revive.OriginalAccount.resolve(runtime, codecs),
    )
    return {
      data: { keys: [], mainTriePrefixes: [originals.prefix] },
      build({ storage, computed }) {
        const mismatches = storage.sumValues(
          "Revive original accounts with incorrect addresses",
          originals,
          (encoded, key) => {
            const [address] = originals.decodeKey(key)
            const raw = accountId.enc(originals.codec.decode(encoded))
            const mapped = raw.subarray(20).every((byte) => byte === 0xee)
              ? raw.subarray(0, 20)
              : Keccak256(raw).subarray(12)
            return toHex(mapped) === address ? 0n : 1n
          },
        )
        return computed("Revive account mappings", () =>
          expect(mismatches.get()).toEqual(0n),
        )
      },
    }
  },
)
