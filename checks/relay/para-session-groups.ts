import { isDeepStrictEqual } from "node:util"
import { relay } from "../../.papi/descriptors/dist/index.js"
import type { StorageCodecs } from "../../src/chain/codecs.ts"
import { relayGenesis } from "../../src/chain/polkadot-genesis.ts"
import { ChainError } from "../../src/chain/source.ts"
import type { RuntimeContext } from "../../src/invariants/definition.ts"
import { expect } from "../../src/invariants/expect.ts"
import {
  keyedStorage,
  storageFor,
  storageValue,
} from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { frameProfile } from "../shared/frame-check.ts"
import { relayV271CodeHash } from "../shared/reference-runtimes.ts"

const { entries } = await storageFor(relay)

const relayProfile = { ...frameProfile, chains: [relayGenesis] } as const

function sessionStorage(runtime: RuntimeContext, codecs: StorageCodecs) {
  if (runtime.installed.codeHash !== relayV271CodeHash)
    throw new ChainError(
      "unsupported",
      "Parachain session semantics are unreviewed for this runtime",
    )
  return {
    session: storageValue(
      entries.ParasShared.CurrentSessionIndex.resolve(runtime, codecs),
    ),
    sessions: keyedStorage(
      entries.ParaSessionInfo.Sessions.resolve(runtime, codecs),
    ),
  }
}

export const paraSessionValidatorGroups = defineProfiledCheck(
  "error",
  relayProfile,
  (runtime, codecs) => {
    const { session, sessions } = sessionStorage(runtime, codecs)
    const scheduler = storageValue(
      entries.ParaScheduler.ValidatorGroups.resolve(runtime, codecs),
    )
    return {
      data: {
        keys: [session.address, scheduler.address],
        mainTriePrefixes: [sessions.prefix],
      },
      build({ storage, computed }) {
        const current = storage.value(session)
        const scheduledGroups = storage.value(scheduler)
        const retained = storage.map(sessions)
        return computed("retained parachain validator groups", () => {
          const index = current.get() ?? 0
          const live = scheduledGroups.get() ?? []
          const recorded = retained.get([index])?.validator_groups
          const matches =
            recorded === undefined
              ? index === 0 && live.length === 0
              : isDeepStrictEqual(live, recorded)
          return expect(matches).toEqual(true, () => ({
            details: {
              session: index,
              liveGroups: live.length,
              retainedGroups: recorded?.length ?? null,
            },
          }))
        })
      },
    }
  },
)

// Inclusion drains pending candidates on session change. The scheduling session
// bounds the core and backing group even for a receipt with an older relay parent.
export const paraPendingAvailability = defineProfiledCheck(
  "error",
  relayProfile,
  (runtime, codecs) => {
    const { session, sessions } = sessionStorage(runtime, codecs)
    const pending = keyedStorage(
      entries.ParaInclusion.V1.resolve(runtime, codecs),
    )
    return {
      data: {
        keys: [session.address],
        mainTriePrefixes: [sessions.prefix, pending.prefix],
      },
      build({ storage, computed }) {
        const current = storage.value(session)
        const retained = storage.map(sessions)
        const invalid = storage
          .map(pending)
          .count(
            "pending candidates outside the scheduling session",
            (candidates, [para]) => {
              if (!candidates.length) return false
              const info = retained.get([current.get() ?? 0])
              if (!info) return true
              return candidates.some(
                ({ descriptor, core, backing_group }) =>
                  descriptor.para_id !== para ||
                  core >= info.n_cores ||
                  backing_group >= info.validator_groups.length,
              )
            },
          )
        return computed("pending availability by para", () =>
          expect(invalid.get()).toEqual(0, () => ({
            details: { session: current.get() ?? 0 },
          })),
        )
      },
    }
  },
)
