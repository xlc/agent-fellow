import { AccountId } from "@polkadot-api/substrate-bindings"
import { polkadotParachains } from "../../src/chain/polkadot-genesis.ts"
import { expect } from "../../src/invariants/expect.ts"
import { frameCheck } from "./frame-check.ts"

const profile = { chains: polkadotParachains }
const account = AccountId()

export const queuedValidatorIds = frameCheck(
  "error",
  ({ Session }) => {
    const queued = Session.QueuedKeys()
    return () => {
      const ids = queued().map(([id]) => id)
      return expect(new Set(ids).size).toEqual(ids.length)
    }
  },
  profile,
)

export const auraAuthoritiesPresent = frameCheck(
  "error",
  ({ Aura, Timestamp }) => {
    const authorities = Aura.Authorities()
    const now = Timestamp.Now()
    return () => expect(now() === 0n || authorities().length > 0).toEqual(true)
  },
  profile,
)

export const collatorCandidateDepositOrder = frameCheck(
  "error",
  ({ CollatorSelection }) => {
    const candidates = CollatorSelection.CandidateList()
    return () => {
      const entries = candidates()
      const sorted = entries.every(
        ({ deposit }, index) => deposit >= (entries[index - 1]?.deposit ?? 0n),
      )
      return expect(sorted).toEqual(true)
    }
  },
  profile,
)

export const collatorCandidateIds = frameCheck(
  "error",
  ({ CollatorSelection }) => {
    const candidates = CollatorSelection.CandidateList()
    return () => {
      const ids = candidates().map(({ who }) => who)
      return expect(new Set(ids).size).toEqual(ids.length)
    }
  },
  profile,
)

export const invulnerableCollatorOrder = frameCheck(
  "error",
  ({ CollatorSelection }) => {
    const invulnerables = CollatorSelection.Invulnerables()
    return () => {
      let previous: Uint8Array | undefined
      for (const id of invulnerables()) {
        const current = account.enc(id)
        if (previous && Buffer.compare(previous, current) > 0)
          return expect(false).toEqual(true)
        previous = current
      }
      return expect(true).toEqual(true)
    }
  },
  profile,
)
