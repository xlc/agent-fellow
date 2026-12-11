import { secp256k1 } from "@noble/curves/secp256k1"
import { Keccak256 } from "@polkadot-api/substrate-bindings"
import { relay } from "../../.papi/descriptors/dist/index.js"
import { relayGenesis } from "../../src/chain/polkadot-genesis.ts"
import { toHex } from "../../src/chain/rpc.ts"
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

const zeroRoot = toHex(new Uint8Array(32))
const invalidAuthorityAddress = new Uint8Array(20)

function authorityAddress(key: string) {
  let uncompressed: Uint8Array
  try {
    uncompressed = secp256k1.Point.fromHex(key.slice(2)).toBytes(false)
  } catch {
    // The deployed BEEFY converter substitutes a zero H160 for an invalid point.
    return invalidAuthorityAddress
  }
  return Keccak256(uncompressed.subarray(1)).subarray(12)
}

function authorityRoot(keys: readonly string[]) {
  let layer = keys.map((key) => Keccak256(authorityAddress(key)))
  while (layer.length > 1) {
    const parents: Uint8Array[] = []
    for (const [index, left] of layer.entries()) {
      if (index % 2 === 1) continue
      const right = layer[index + 1]
      parents.push(right ? Keccak256(Buffer.concat([left, right])) : left)
    }
    layer = parents
  }
  const root = layer[0]
  return { len: keys.length, keyset_commitment: root ? toHex(root) : zeroRoot }
}

export const beefyMmrAuthorityRoots = defineProfiledCheck(
  "error",
  profile,
  (runtime, codecs) => {
    if (
      runtime.installed.codeHash !==
      "0xc39acd52d281ad84224d45c78da39901dd37f2f80a9c2b85b03d0e902c6b762b"
    )
      throw new ChainError(
        "unsupported",
        "BEEFY key commitments are unreviewed for this runtime",
      )

    const { Beefy, BeefyMmrLeaf, System } = entries
    const start = storageValue(Beefy.GenesisBlock.resolve(runtime, codecs))
    const height = storageValue(System.Number.resolve(runtime, codecs))
    const setId = storageValue(Beefy.ValidatorSetId.resolve(runtime, codecs))
    const currentKeys = storageValue(Beefy.Authorities.resolve(runtime, codecs))
    const nextKeys = storageValue(
      Beefy.NextAuthorities.resolve(runtime, codecs),
    )
    const currentCommitment = storageValue(
      BeefyMmrLeaf.BeefyAuthorities.resolve(runtime, codecs),
    )
    const nextCommitment = storageValue(
      BeefyMmrLeaf.BeefyNextAuthorities.resolve(runtime, codecs),
    )
    return {
      data: {
        keys: [
          start.address,
          height.address,
          setId.address,
          currentKeys.address,
          nextKeys.address,
          currentCommitment.address,
          nextCommitment.address,
        ],
        mainTriePrefixes: [],
      },
      build({ storage, computed }) {
        const genesis = storage.value(start)
        const block = storage.value(height)
        const activeId = storage.value(setId)
        const activeKeys = storage.value(currentKeys)
        const queuedKeys = storage.value(nextKeys)
        const activeCommitment = storage.value(currentCommitment)
        const queuedCommitment = storage.value(nextCommitment)
        const activeRoot = computed("active BEEFY authority root", () =>
          authorityRoot(activeKeys.get() ?? []),
        )
        const queuedRoot = computed("queued BEEFY authority root", () =>
          authorityRoot(queuedKeys.get() ?? []),
        )
        return computed("BEEFY MMR authority roots", () => {
          const enabledAt = genesis.get()
          if (enabledAt === undefined || (block.get() ?? 0) < enabledAt)
            return expect(true).toEqual(true)
          const id = activeId.get() ?? 0n
          return expect({
            active: activeCommitment.get(),
            queued: queuedCommitment.get(),
          }).toEqual({
            active: { id, ...activeRoot.get() },
            queued: { id: id + 1n, ...queuedRoot.get() },
          })
        })
      },
    }
  },
)
