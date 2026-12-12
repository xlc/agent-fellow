import type { FixedSizeArray, SizedHex } from "polkadot-api"
import { collectives } from "../../.papi/descriptors/dist/index.js"
import {
  assetHubGenesis,
  collectivesGenesis,
} from "../../src/chain/polkadot-genesis.ts"
import type { Hex } from "../../src/chain/source.ts"
import { expect } from "../../src/invariants/expect.ts"
import { findingFingerprint } from "../../src/invariants/finding-fingerprint.ts"
import {
  keyedStorage,
  type StorageEntry,
  storageFor,
} from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { assetHubStorage } from "../../src/runtime/asset-hub-storage.ts"
import { frameProfile } from "./frame-check.ts"

type TaskAddress = FixedSizeArray<2, number>
type Task = { maybe_id?: SizedHex<32> }
type Retry = { remaining: number; total_retries: number }

type SchedulerEntries = {
  Agenda: StorageEntry<[number], readonly (Task | undefined)[]>
  Lookup: StorageEntry<[SizedHex<32>], TaskAddress>
  Retries: StorageEntry<[TaskAddress], Retry>
}

function schedulerCheck(genesis: Hex, entries: SchedulerEntries) {
  return defineProfiledCheck(
    "error",
    { ...frameProfile, chains: [genesis] },
    (runtime, codecs) => {
      const agenda = keyedStorage(entries.Agenda.resolve(runtime, codecs))
      const lookup = keyedStorage(entries.Lookup.resolve(runtime, codecs))
      const retries = keyedStorage(entries.Retries.resolve(runtime, codecs))
      return {
        data: {
          keys: [],
          mainTriePrefixes: [agenda.prefix, lookup.prefix, retries.prefix],
        },
        build({ storage, computed }) {
          const agendas = storage.map(agenda)
          const names = storage.map(lookup)
          const retryRows = storage.map(retries)
          const taskAt = ([block, slot]: TaskAddress) =>
            block === undefined || slot === undefined
              ? undefined
              : agendas.get([block])?.[slot]
          const staleNames = names.filter(
            "scheduler names without their agenda task",
            (address, [name]) => taskAt(address)?.maybe_id !== name,
          )
          const unindexedAgendas = agendas.count(
            "agendas with unindexed named tasks",
            (tasks, [block]) =>
              tasks.some((task, slot) => {
                const name = task?.maybe_id
                if (name === undefined) return false
                const address = names.get([name])
                return address?.[0] !== block || address[1] !== slot
              }),
          )
          const invalidRetries = retryRows.count(
            "scheduler retries outside their bound or missing task",
            ({ remaining, total_retries }, [address]) =>
              remaining > total_retries || taskAt(address) === undefined,
          )
          return computed("scheduler agenda integrity", () => {
            const stale = [...staleNames.entries()]
            const findings = {
              staleNames: stale.length,
              unindexedAgendas: unindexedAgendas.get(),
              invalidRetries: invalidRetries.get(),
            }
            return expect(findings).toEqual(
              { staleNames: 0, unindexedAgendas: 0, invalidRetries: 0 },
              () => {
                if (
                  findings.unindexedAgendas ||
                  findings.invalidRetries ||
                  stale.some(([, address]) => taskAt(address) !== undefined)
                )
                  return {}
                return {
                  fingerprint: findingFingerprint(
                    stale.map(([[name], address]) => [name, ...address]),
                  ),
                }
              },
            )
          })
        },
      }
    },
  )
}

const collectivesStorage = await storageFor(collectives)
export const assetHubScheduler = schedulerCheck(
  assetHubGenesis,
  assetHubStorage.entries.Scheduler,
)
export const collectivesScheduler = schedulerCheck(
  collectivesGenesis,
  collectivesStorage.entries.Scheduler,
)
