import { isDeepStrictEqual } from "node:util"
import { Blake2256 } from "@polkadot-api/substrate-bindings"
import type { StorageCodec } from "../../src/chain/codecs.ts"
import { assetHubGenesis } from "../../src/chain/polkadot-genesis.ts"
import { toHex } from "../../src/chain/rpc.ts"
import { expect } from "../../src/invariants/expect.ts"
import {
  keyedStorage,
  storageValue,
} from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import type { ReactiveMap } from "../../src/reactive/collection.ts"
import { assetHubStorage } from "../../src/runtime/asset-hub-storage.ts"
import { frameProfile } from "../shared/frame-check.ts"
import { requirePolkadotV270 } from "../shared/reference-runtimes.ts"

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
  for (const key of pages.keys())
    if (key[0] === round && pages.get(key) !== hashes.get(key)) mismatches++
  for (const key of hashes.keys())
    if (key[0] === round && !pages.has(key)) mismatches++
  return mismatches
}

export const electionSnapshotHashes = defineProfiledCheck(
  "error",
  profile,
  (runtime, codecs) => {
    requirePolkadotV270(
      assetHubGenesis,
      runtime.installed.codeHash,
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

type Score = {
  minimal_stake: bigint
  sum_stake: bigint
  sum_stake_squared: bigint
}

// The pallet ranks weakest first. A lower squared sum breaks ties in favor of the submitter.
function strongerThan(left: Score, right: Score) {
  if (left.minimal_stake !== right.minimal_stake)
    return left.minimal_stake > right.minimal_stake
  if (left.sum_stake !== right.sum_stake)
    return left.sum_stake > right.sum_stake
  return left.sum_stake_squared < right.sum_stake_squared
}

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
          const ranked = new Set<string>()
          let previous: Score | undefined
          for (const [account, score] of rankings.get([round]) ?? []) {
            if (ranked.has(account)) mismatches++
            if (previous && strongerThan(previous, score)) mismatches++
            ranked.add(account)
            previous = score
            if (
              !isDeepStrictEqual(
                metadata.get([round, account])?.claimed_score,
                score,
              )
            )
              mismatches++
          }
          for (const [submissionRound, account] of metadata.keys())
            if (submissionRound === round && !ranked.has(account)) mismatches++
          return expect(mismatches).toEqual(0)
        })
      },
    }
  },
)
