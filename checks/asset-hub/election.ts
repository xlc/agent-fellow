import { isDeepStrictEqual } from "node:util"
import { Blake2256 } from "@polkadot-api/substrate-bindings"
import type { StorageCodec } from "../../src/chain/codecs.ts"
import { assetHubGenesis } from "../../src/chain/polkadot-genesis.ts"
import { toHex } from "../../src/chain/rpc.ts"
import { ChainError } from "../../src/chain/source.ts"
import { expect } from "../../src/invariants/expect.ts"
import {
  keyedStorage,
  storageValue,
} from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import type { ReactiveMap } from "../../src/reactive/collection.ts"
import { assetHubStorage } from "../../src/runtime/asset-hub-storage.ts"
import { frameProfile } from "../shared/frame-check.ts"

const { MultiBlockElection: Election, MultiBlockElectionSigned: Signed } =
  assetHubStorage.entries
const profile = { ...frameProfile, chains: [assetHubGenesis] as const }
type PageKey = Parameters<
  ReturnType<typeof Election.PagedVoterSnapshot.resolve>["key"]
>

function snapshotDigests(codec: StorageCodec) {
  // The pallet hashes the same SCALE buffer it writes to storage.
  return keyedStorage<PageKey, string>({
    ...codec,
    identity: `${codec.identity}:blake2-256`,
    decode: (encoded) => toHex(Blake2256(encoded)),
  })
}

function mismatchedPages(
  pages: ReactiveMap<PageKey, string>,
  hashes: ReactiveMap<PageKey, string>,
  round: number,
) {
  let mismatches = 0
  for (const [key, digest] of pages.entries())
    if (key[0] === round && hashes.get(key) !== digest) mismatches++
  for (const [key] of hashes.entries())
    if (key[0] === round && !pages.has(key)) mismatches++
  return mismatches
}

export const electionSnapshotHashes = defineProfiledCheck(
  "error",
  profile,
  (runtime, codecs) => {
    if (
      runtime.installed.codeHash !==
      "0x5b3096591215e8965fcd3a1b20ebe4d982443dcc6262021bd597cdd84d4bd136"
    )
      throw new ChainError(
        "unsupported",
        "Election snapshot hashing is unreviewed for this runtime",
      )
    const phase = storageValue(Election.CurrentPhase.resolve(runtime, codecs))
    const round = storageValue(Election.Round.resolve(runtime, codecs))
    const voterPages = snapshotDigests(
      Election.PagedVoterSnapshot.resolve(runtime, codecs),
    )
    const voterHashes = keyedStorage(
      Election.PagedVoterSnapshotHash.resolve(runtime, codecs),
    )
    const targetPages = snapshotDigests(
      Election.PagedTargetSnapshot.resolve(runtime, codecs),
    )
    const targetHashes = keyedStorage(
      Election.PagedTargetSnapshotHash.resolve(runtime, codecs),
    )
    return {
      data: {
        keys: [phase.address, round.address],
        mainTriePrefixes: [
          voterPages.prefix,
          voterHashes.prefix,
          targetPages.prefix,
          targetHashes.prefix,
        ],
      },
      build({ storage, computed }) {
        const activePhase = storage.value(phase)
        const activeRound = storage.value(round)
        const voters = storage.map(voterPages)
        const voterDigests = storage.map(voterHashes)
        const targets = storage.map(targetPages)
        const targetDigests = storage.map(targetHashes)
        return computed("election snapshot hashes", () => {
          const phase = activePhase.get()
          if (phase === undefined || phase.type === "Off")
            return expect(true).toEqual(true)
          const round = activeRound.get() ?? 0
          return expect({
            voterPageMismatches: mismatchedPages(voters, voterDigests, round),
            targetPageMismatches: mismatchedPages(
              targets,
              targetDigests,
              round,
            ),
          }).toEqual({ voterPageMismatches: 0, targetPageMismatches: 0 })
        })
      },
    }
  },
)

export const electionSignedScores = defineProfiledCheck(
  "error",
  profile,
  (runtime, codecs) => {
    const phase = storageValue(Election.CurrentPhase.resolve(runtime, codecs))
    const round = storageValue(Election.Round.resolve(runtime, codecs))
    const scores = keyedStorage(Signed.SortedScores.resolve(runtime, codecs))
    const submissions = keyedStorage(
      Signed.SubmissionMetadataStorage.resolve(runtime, codecs),
    )
    return {
      data: {
        keys: [phase.address, round.address],
        mainTriePrefixes: [scores.prefix, submissions.prefix],
      },
      build({ storage, computed }) {
        const activePhase = storage.value(phase)
        const activeRound = storage.value(round)
        const rankings = storage.map(scores)
        const metadata = storage.map(submissions)
        return computed("election signed scores", () => {
          if (activePhase.get()?.type !== "Signed")
            return expect(true).toEqual(true)
          const round = activeRound.get() ?? 0
          let mismatches = 0
          for (const [account, score] of rankings.get([round]) ?? []) {
            if (
              !isDeepStrictEqual(
                metadata.get([round, account])?.claimed_score,
                score,
              )
            )
              mismatches++
          }
          return expect(mismatches).toEqual(0)
        })
      },
    }
  },
)
