import { relay } from "../../.papi/descriptors/dist/index.js"
import { relayGenesis } from "../../src/chain/polkadot-genesis.ts"
import { ChainError } from "../../src/chain/source.ts"
import { expect } from "../../src/invariants/expect.ts"
import {
  keyedStorage,
  storageFor,
  storageValue,
} from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { frameProfile } from "../shared/frame-check.ts"

const profile = { ...frameProfile, chains: [relayGenesis] as const }
const { entries } = await storageFor(relay)
const reviewedRegistrarRuntime =
  "0xc39acd52d281ad84224d45c78da39901dd37f2f80a9c2b85b03d0e902c6b762b"
const parachainLifecycles = new Set([
  "Parachain",
  "DowngradingParachain",
  "OffboardingParachain",
])

export const parachainRegistrations = defineProfiledCheck(
  "error",
  profile,
  (runtime, codecs) => {
    const { Parachains, ParaLifecycles, Heads, CurrentCodeHash } = entries.Paras
    const registered = storageValue(Parachains.resolve(runtime, codecs))
    const lifecycles = keyedStorage(ParaLifecycles.resolve(runtime, codecs))
    const heads = keyedStorage(Heads.resolve(runtime, codecs))
    const hashes = keyedStorage(CurrentCodeHash.resolve(runtime, codecs))
    const deposits = keyedStorage(
      entries.Registrar.Paras.resolve(runtime, codecs),
    )
    return {
      data: {
        keys: [registered.address],
        mainTriePrefixes: [
          lifecycles.prefix,
          heads.prefix,
          hashes.prefix,
          deposits.prefix,
        ],
      },
      build({ storage, computed }) {
        const list = storage.value(registered)
        const parachains = computed(
          "registered parachain IDs",
          () => new Set(list.get()),
        )
        const lifecycle = storage.map(lifecycles)
        const head = storage.map(heads)
        const hash = storage.map(hashes)
        const missingFromList = storage
          .map(deposits)
          .count(
            "stable registered parachains outside the parachain list",
            (_, [id]) =>
              lifecycle.get([id])?.type === "Parachain" &&
              !parachains.get().has(id),
          )
        return computed("parachain registry integrity", () => {
          let incomplete = 0
          for (const id of parachains.get()) {
            const phase = lifecycle.get([id])?.type
            const active = phase !== undefined && parachainLifecycles.has(phase)
            if (!active || !head.has([id]) || !hash.has([id])) incomplete++
          }
          return expect({
            incompleteParachains: incomplete,
            missingFromList: missingFromList.get(),
          }).toEqual({ incompleteParachains: 0, missingFromList: 0 })
        })
      },
    }
  },
)

export const parachainValidationCode = defineProfiledCheck(
  "error",
  profile,
  (runtime, codecs) => {
    const { CurrentCodeHash, PastCodeHash, FutureCodeHash, CodeByHash } =
      entries.Paras
    const current = keyedStorage(CurrentCodeHash.resolve(runtime, codecs))
    const past = keyedStorage(PastCodeHash.resolve(runtime, codecs))
    const future = keyedStorage(FutureCodeHash.resolve(runtime, codecs))
    const code = keyedStorage(CodeByHash.resolve(runtime, codecs))
    return {
      data: {
        keys: [],
        mainTriePrefixes: [
          code.prefix,
          current.prefix,
          past.prefix,
          future.prefix,
        ],
      },
      build({ storage, computed }) {
        const wasm = storage.map(code)
        const missing = (hash: Parameters<typeof wasm.has>[0][0]) =>
          !wasm.has([hash])
        const missingCurrent = storage
          .map(current)
          .count("missing current validation code", missing)
        const missingPast = storage
          .map(past)
          .count("missing past validation code", missing)
        const missingFuture = storage
          .map(future)
          .count("missing future validation code", missing)
        return computed("parachain validation code coverage", () =>
          expect({
            current: missingCurrent.get(),
            past: missingPast.get(),
            future: missingFuture.get(),
          }).toEqual({ current: 0, past: 0, future: 0 }),
        )
      },
    }
  },
)

export const parachainPvfVotes = defineProfiledCheck(
  "error",
  profile,
  (runtime, codecs) => {
    const { PvfActiveVoteList, PvfActiveVoteMap } = entries.Paras
    const list = storageValue(PvfActiveVoteList.resolve(runtime, codecs))
    const map = keyedStorage(PvfActiveVoteMap.resolve(runtime, codecs))
    return {
      data: { keys: [list.address], mainTriePrefixes: [map.prefix] },
      build({ storage, computed }) {
        const ids = storage.value(list)
        const listed = computed(
          "PVF hashes with active votes",
          () => new Set(ids.get()),
        )
        const votes = storage.map(map)
        const unlisted = votes.count(
          "unlisted PVF votes",
          (_, [id]) => !listed.get().has(id),
        )
        return computed("PVF vote index integrity", () =>
          expect({
            missingVotes: [...listed.get()].filter((id) => !votes.has([id]))
              .length,
            unlistedVotes: unlisted.get(),
            uniqueVoteHashes: listed.get().size === (ids.get()?.length ?? 0),
          }).toEqual({
            missingVotes: 0,
            unlistedVotes: 0,
            uniqueVoteHashes: true,
          }),
        )
      },
    }
  },
)

export const registrarDepositsCovered = defineProfiledCheck(
  "error",
  profile,
  (runtime, codecs) => {
    if (runtime.installed.codeHash !== reviewedRegistrarRuntime)
      throw new ChainError(
        "unsupported",
        "Relay registrar deposit accounting is unreviewed for this runtime",
      )
    const registrar = keyedStorage(
      entries.Registrar.Paras.resolve(runtime, codecs),
    )
    const accounts = keyedStorage(
      entries.System.Account.resolve(runtime, codecs),
    )
    return {
      data: { keys: [], mainTriePrefixes: [registrar.prefix, accounts.prefix] },
      build({ storage, computed }) {
        const balances = storage.map(accounts)
        const deposits = storage.groupSums(
          "registrar deposits by manager",
          registrar,
          ({ manager, deposit }) => [accounts.encode([manager]), [deposit]],
        )
        return computed("registrar deposit coverage", () => {
          let uncoveredManagers = 0
          for (const key of deposits.keys()) {
            const [required = 0n] = deposits.get(key)
            if (
              required >
              (balances.get(accounts.decodeKey(key))?.data.reserved ?? 0n)
            )
              uncoveredManagers++
          }
          return expect(uncoveredManagers).toEqual(0)
        })
      },
    }
  },
)
