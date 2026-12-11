import { relay } from "../../.papi/descriptors/dist/index.js"
import { relayGenesis } from "../../src/chain/polkadot-genesis.ts"
import { expect } from "../../src/invariants/expect.ts"
import { storageFor } from "../../src/invariants/papi-storage.ts"
import { frameProfile } from "../shared/frame-check.ts"

const check = (await storageFor(relay)).checks({
  ...frameProfile,
  chains: [relayGenesis],
})

export const queuedValidatorIds = check("error", ({ Session }) => {
  const queued = Session.QueuedKeys()
  return () => {
    const ids = queued().map(([id]) => id)
    return expect(new Set(ids).size).toEqual(ids.length)
  }
})

export const authorityDiscoveryKeys = check(
  "error",
  ({ AuthorityDiscovery }) => {
    const current = AuthorityDiscovery.Keys()
    const next = AuthorityDiscovery.NextKeys()
    return () => {
      const keys = current()
      const nextKeys = next()
      return expect([new Set(keys).size, new Set(nextKeys).size]).toEqual([
        keys.length,
        nextKeys.length,
      ])
    }
  },
)

export const babeEpochConfigPresent = check("error", ({ Babe }) => {
  const genesis = Babe.GenesisSlot()
  const config = Babe.EpochConfig()
  return () => expect(genesis() === 0n || config() !== undefined).toEqual(true)
})

export const babeSlotBounds = check("error", ({ Babe }) => {
  const genesis = Babe.GenesisSlot()
  const current = Babe.CurrentSlot()
  return () => expect(genesis()).toBeLessThanOrEqual(current())
})

export const babeSkippedEpochOrder = check("error", ({ Babe }) => {
  const skipped = Babe.SkippedEpochs()
  return () => {
    let previous = -1n
    for (const [epoch, session] of skipped()) {
      if (epoch <= previous || epoch < BigInt(session))
        return expect(false).toEqual(true)
      previous = epoch
    }
    return expect(true).toEqual(true)
  }
})

export const grandpaAuthorityIds = check("error", ({ Grandpa }) => {
  const authorities = Grandpa.Authorities()
  return () => {
    const ids = authorities().map(([id]) => id)
    return expect(new Set(ids).size).toEqual(ids.length)
  }
})

export const beefyAuthorityIds = check("error", ({ Beefy }) => {
  const current = Beefy.Authorities()
  const next = Beefy.NextAuthorities()
  return () => {
    const first = current()
    const second = next()
    return expect([new Set(first).size, new Set(second).size]).toEqual([
      first.length,
      second.length,
    ])
  }
})

export const relayForwardBlockBounds = check(
  "error",
  ({ AccumulateForward, System }) => {
    const last = AccumulateForward.LastForwardBlock()
    const number = System.Number()
    return () => expect(last() ?? 0).toBeLessThanOrEqual(number())
  },
)
