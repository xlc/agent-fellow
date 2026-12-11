import { people } from "../../.papi/descriptors/dist/index.js"
import { peopleGenesis } from "../../src/chain/polkadot-genesis.ts"
import { expect } from "../../src/invariants/expect.ts"
import { keyedStorage, storageFor } from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { frameProfile } from "../shared/frame-check.ts"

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
