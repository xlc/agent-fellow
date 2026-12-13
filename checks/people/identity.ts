import { people } from "../../.papi/descriptors/dist/index.js"
import { peopleGenesis } from "../../src/chain/polkadot-genesis.ts"
import { ChainError } from "../../src/chain/source.ts"
import { expect } from "../../src/invariants/expect.ts"
import { keyedStorage, storageFor } from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { frameProfile } from "../shared/frame-check.ts"
import {
  peopleV271CodeHash,
  polkadotV270CodeHash,
} from "../shared/reference-runtimes.ts"

const profile = { ...frameProfile, chains: [peopleGenesis] as const }
const { entries, checks } = await storageFor(people)
const Identity = entries.Identity

export const identitySubAccounts = defineProfiledCheck(
  "error",
  profile,
  (runtime, codecs) => {
    const parents = keyedStorage(Identity.SuperOf.resolve(runtime, codecs))
    const children = keyedStorage(Identity.SubsOf.resolve(runtime, codecs))
    return {
      data: { keys: [], mainTriePrefixes: [parents.prefix, children.prefix] },
      build({ storage, computed }) {
        const parentByChild = storage.map(parents)
        const childrenByParent = storage.map(children)
        const memberships = childrenByParent.map(
          "identity sub-account sets",
          ([, accounts]) => new Set(accounts),
        )
        const missingChild = parentByChild.count(
          "missing identity sub-account associations",
          ([parent], [child]) => !memberships.get([parent])?.has(child),
        )
        const wrongParents = childrenByParent.count(
          "parents with mismatched sub-accounts",
          ([, accounts], [parent]) =>
            accounts.some(
              (child) => parentByChild.get([child])?.[0] !== parent,
            ),
        )
        return computed("identity sub-account integrity", () =>
          expect({
            missingChild: missingChild.get(),
            wrongParents: wrongParents.get(),
          }).toEqual({ missingChild: 0, wrongParents: 0 }),
        )
      },
    }
  },
)

export const identityUsernameReferences = defineProfiledCheck(
  "error",
  profile,
  (runtime, codecs) => {
    const usernames = keyedStorage(
      Identity.UsernameInfoOf.resolve(runtime, codecs),
    )
    const pending = keyedStorage(
      Identity.PendingUsernames.resolve(runtime, codecs),
    )
    const unbinding = keyedStorage(
      Identity.UnbindingUsernames.resolve(runtime, codecs),
    )
    const primary = keyedStorage(Identity.UsernameOf.resolve(runtime, codecs))
    return {
      data: {
        keys: [],
        mainTriePrefixes: [
          usernames.prefix,
          pending.prefix,
          unbinding.prefix,
          primary.prefix,
        ],
      },
      build({ storage, computed }) {
        const owners = storage.map(usernames)
        const duplicates = storage
          .map(pending)
          .count("pending usernames already assigned", (_, key) =>
            owners.has(key),
          )
        const unowned = storage
          .map(unbinding)
          .count(
            "unbinding usernames without an owner",
            (_, key) => !owners.has(key),
          )
        const wrongOwners = storage
          .map(primary)
          .count(
            "primary usernames without the recorded owner",
            (name, [account]) => owners.get([name])?.owner !== account,
          )
        return computed("identity username integrity", () =>
          expect({
            duplicatePendingUsernames: duplicates.get(),
            unownedUnbindingUsernames: unowned.get(),
            wrongPrimaryOwners: wrongOwners.get(),
          }).toEqual({
            duplicatePendingUsernames: 0,
            unownedUnbindingUsernames: 0,
            wrongPrimaryOwners: 0,
          }),
        )
      },
    }
  },
)

export const identityJudgementOrder = checks(profile)(
  "error",
  ({ Identity }) => {
    const misordered = Identity.IdentityOf.count(({ judgements }) => {
      let previous = -1
      for (const [registrar] of judgements) {
        if (previous >= registrar) return true
        previous = registrar
      }
      return false
    })
    return () => expect(misordered()).toEqual(0n)
  },
)
export const identityDepositsCovered = defineProfiledCheck(
  "error",
  profile,
  (runtime, codecs) => {
    const { codeHash } = runtime.installed
    if (
      codeHash !== peopleV271CodeHash &&
      codeHash !== polkadotV270CodeHash(peopleGenesis)
    )
      throw new ChainError(
        "unsupported",
        "Identity deposit semantics are unreviewed for this runtime",
      )
    const registrations = keyedStorage(
      Identity.IdentityOf.resolve(runtime, codecs),
    )
    const subs = keyedStorage(Identity.SubsOf.resolve(runtime, codecs))
    const accounts = keyedStorage(
      entries.System.Account.resolve(runtime, codecs),
    )
    return {
      data: {
        keys: [],
        mainTriePrefixes: [registrations.prefix, subs.prefix, accounts.prefix],
      },
      build({ storage, computed }) {
        const deposits = storage
          .map(registrations)
          .map(
            "identity deposits and pending judgement fees",
            ({ deposit, judgements }) => ({
              identity: deposit,
              fees: judgements.reduce(
                (total, [, judgement]) =>
                  judgement.type === "FeePaid"
                    ? total + judgement.value
                    : total,
                0n,
              ),
            }),
          )
        const subDeposits = storage.map(subs)
        const balances = storage.map(accounts)
        const reservedFor = (owner: [string]) =>
          balances.get(owner)?.data.reserved ?? 0n
        const underfunded = deposits.filter(
          "underfunded identity registrations",
          ({ identity, fees }, owner) =>
            identity + fees + (subDeposits.get(owner)?.[0] ?? 0n) >
            reservedFor(owner),
        )
        const underfundedSubs = subDeposits.filter(
          "underfunded sub-account deposits without a registration",
          ([amount], owner) =>
            !deposits.has(owner) && amount > reservedFor(owner),
        )
        const registrationFailures = underfunded.count(
          "underfunded registration count",
        )
        const subFailures = underfundedSubs.count(
          "underfunded sub-account deposit count",
        )
        return computed("identity deposit coverage", () => {
          const count = registrationFailures.get() + subFailures.get()
          return expect(count).toEqual(0, () => {
            const sampleLimit = 5
            const owners = [...underfunded.keys(), ...underfundedSubs.keys()]
              .map(([account]) => account)
              .sort()
              .slice(0, sampleLimit)
            return {
              details: {
                count,
                truncated: count > sampleLimit,
                accounts: owners.map((account) => {
                  const owner: [string] = [account]
                  const { identity = 0n, fees = 0n } = deposits.get(owner) ?? {}
                  const subs = subDeposits.get(owner)?.[0] ?? 0n
                  return {
                    account,
                    required: String(identity + fees + subs),
                    reserved: String(reservedFor(owner)),
                    identity: String(identity),
                    fees: String(fees),
                    subs: String(subs),
                  }
                }),
              },
            }
          })
        })
      },
    }
  },
)
