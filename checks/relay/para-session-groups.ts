import { isDeepStrictEqual } from "node:util"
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
import { relayV271CodeHash } from "../shared/reference-runtimes.ts"

const { entries } = await storageFor(relay)

export const paraSessionValidatorGroups = defineProfiledCheck(
  "error",
  { ...frameProfile, chains: [relayGenesis] },
  (runtime, codecs) => {
    if (runtime.installed.codeHash !== relayV271CodeHash)
      throw new ChainError(
        "unsupported",
        "Parachain scheduler session semantics are unreviewed for this runtime",
      )
    const session = storageValue(
      entries.ParasShared.CurrentSessionIndex.resolve(runtime, codecs),
    )
    const scheduler = storageValue(
      entries.ParaScheduler.ValidatorGroups.resolve(runtime, codecs),
    )
    const sessions = keyedStorage(
      entries.ParaSessionInfo.Sessions.resolve(runtime, codecs),
    )
    return {
      data: {
        keys: [session.address, scheduler.address],
        mainTriePrefixes: [sessions.prefix],
      },
      build({ storage, computed }) {
        const current = storage.value(session)
        const scheduledGroups = storage.value(scheduler)
        const retainedSessions = storage.map(sessions)
        return computed("retained parachain validator groups", () => {
          const index = current.get() ?? 0
          const live = scheduledGroups.get() ?? []
          const recorded = retainedSessions.get([index])?.validator_groups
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
