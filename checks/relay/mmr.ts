import { relay } from "../../.papi/descriptors/dist/index.js"
import { relayGenesis } from "../../src/chain/polkadot-genesis.ts"
import { expect } from "../../src/invariants/expect.ts"
import {
  keyedStorage,
  storageFor,
  storageValue,
} from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { frameProfile } from "../shared/frame-check.ts"

const profile = { ...frameProfile, chains: [relayGenesis] as const }
const { entries, checks } = await storageFor(relay)

function peakPositions(leaves: bigint) {
  const peaks: bigint[] = []
  let nodes = 0n
  // The set bits give the perfect subtrees from largest to smallest.
  for (
    let width = 1n << BigInt(leaves.toString(2).length - 1);
    width > 0n;
    width >>= 1n
  ) {
    if ((leaves & width) === 0n) continue
    nodes += 2n * width - 1n
    peaks.push(nodes - 1n)
  }
  return peaks
}

export const mmrPeakPositions = defineProfiledCheck(
  "error",
  profile,
  (runtime, codecs) => {
    const leaves = storageValue(
      entries.Mmr.NumberOfLeaves.resolve(runtime, codecs),
    )
    const nodes = keyedStorage(entries.Mmr.Nodes.resolve(runtime, codecs))
    return {
      data: { keys: [leaves.address], mainTriePrefixes: [nodes.prefix] },
      build({ storage, computed }) {
        const size = storage.value(leaves)
        const peaks = storage.map(nodes)
        const positions = computed("stored MMR positions", () =>
          Array.from(peaks.entries(), ([[position]]) => position).sort(
            (left, right) => (left < right ? -1 : left > right ? 1 : 0),
          ),
        )
        return computed("MMR peak positions", () =>
          expect(positions.get()).toEqual(peakPositions(size.get() ?? 0n)),
        )
      },
    }
  },
)

export const beefySetSessions = defineProfiledCheck(
  "error",
  profile,
  (runtime, codecs) => {
    const { Beefy, System } = entries
    const start = storageValue(Beefy.GenesisBlock.resolve(runtime, codecs))
    const height = storageValue(System.Number.resolve(runtime, codecs))
    const current = storageValue(Beefy.ValidatorSetId.resolve(runtime, codecs))
    const sessions = keyedStorage(Beefy.SetIdSession.resolve(runtime, codecs))
    return {
      data: {
        keys: [start.address, height.address, current.address],
        mainTriePrefixes: [sessions.prefix],
      },
      build({ storage, computed }) {
        const genesis = storage.value(start)
        const number = storage.value(height)
        const setId = storage.value(current)
        const sessionRows = storage.map(sessions)
        const beyond = sessionRows.count(
          "future BEEFY set session keys",
          (_, [id]) => id > (setId.get() ?? 0n),
        )
        return computed("BEEFY set session integrity", () => {
          const enabledAt = genesis.get()
          if (enabledAt === undefined || (number.get() ?? 0) < enabledAt)
            return expect(true).toEqual(true)
          return expect({
            currentSetHasSession: sessionRows.has([setId.get() ?? 0n]),
            futureSetSessions: beyond.get(),
          }).toEqual({ currentSetHasSession: true, futureSetSessions: 0 })
        })
      },
    }
  },
)

export const beefyMmrAuthoritySets = checks(profile)(
  "error",
  ({ Beefy, BeefyMmrLeaf, System }) => {
    const genesis = Beefy.GenesisBlock()
    const number = System.Number()
    const current = BeefyMmrLeaf.BeefyAuthorities()
    const next = BeefyMmrLeaf.BeefyNextAuthorities()
    return () => {
      const enabledAt = genesis()
      if (enabledAt === undefined || number() < enabledAt)
        return expect(true).toEqual(true)
      const active = current()
      const following = next()
      return expect({
        consecutiveIds: following.id === active.id + 1n,
        populatedSets: active.len > 0 && following.len > 0,
      }).toEqual({ consecutiveIds: true, populatedSets: true })
    }
  },
)
