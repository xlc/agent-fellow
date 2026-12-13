import {
  decAnyMetadata,
  type UnifiedMetadata,
  unifyMetadata,
} from "@polkadot-api/substrate-bindings"
import { collectives } from "../../.papi/descriptors/dist/index.js"
import { collectivesGenesis } from "../../src/chain/polkadot-genesis.ts"
import { ChainError } from "../../src/chain/source.ts"
import { expect } from "../../src/invariants/expect.ts"
import { keyedStorage, storageFor } from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { frameProfile } from "../shared/frame-check.ts"
import {
  collectivesV271CodeHash,
  polkadotV270CodeHash,
} from "../shared/reference-runtimes.ts"

const { entries } = await storageFor(collectives)
const referendumPallets = [
  "FellowshipReferenda",
  "AmbassadorReferenda",
] as const
const sampleLimit = 5

function nudgeSelector(metadata: UnifiedMetadata, name: string) {
  const pallet = metadata.pallets.find((item) => item.name === name)
  const calls = pallet?.calls && metadata.lookup[pallet.calls.type]?.def
  const nudge =
    calls?.tag === "variant"
      ? calls.value.find(({ name }) => name === "nudge_referendum")
      : undefined
  const index = nudge?.fields[0]
  const type = index && metadata.lookup[index.type]?.def
  if (
    !pallet ||
    !nudge ||
    nudge.fields.length !== 1 ||
    index?.name !== "index" ||
    type?.tag !== "primitive" ||
    type.value.tag !== "u32"
  )
    throw new ChainError("unsupported", `Unknown ${name} nudge call layout`)
  return [pallet.index, nudge.index] as const
}

export const referendaSchedulerAlarms = defineProfiledCheck(
  "error",
  { ...frameProfile, chains: [collectivesGenesis], revision: "2" },
  (runtime, codecs) => {
    const { codeHash } = runtime.installed
    if (
      codeHash !== collectivesV271CodeHash &&
      codeHash !== polkadotV270CodeHash(collectivesGenesis)
    )
      throw new ChainError(
        "unsupported",
        "Referendum alarm semantics are unreviewed for this runtime",
      )
    const metadata = unifyMetadata(decAnyMetadata(runtime.installed.metadata))
    const agenda = keyedStorage(
      entries.Scheduler.Agenda.resolve(runtime, codecs),
    )
    const referenda = referendumPallets.map((name) => ({
      name,
      selector: nudgeSelector(metadata, name),
      rows: keyedStorage(
        entries[name].ReferendumInfoFor.resolve(runtime, codecs),
      ),
    }))
    return {
      data: {
        keys: [],
        mainTriePrefixes: [
          agenda.prefix,
          ...referenda.map(({ rows }) => rows.prefix),
        ],
      },
      build({ storage, computed }) {
        const tasks = storage.map(agenda)
        const instances = referenda.map(
          ({ name, rows, selector: [pallet, method] }) => {
            const invalid = storage
              .map(rows)
              .filter(
                `${name} alarms without an executable scheduler call`,
                (record, [index]) => {
                  if (
                    record.type !== "Ongoing" ||
                    record.value.alarm === undefined
                  )
                    return false
                  const [, [height, slot]] = record.value.alarm
                  if (height === undefined || slot === undefined) return true
                  const task = tasks.get([height])?.[slot]
                  if (
                    task?.origin.type !== "system" ||
                    task.origin.value.type !== "Root" ||
                    task.call.type !== "Inline"
                  )
                    return true
                  const bytes = task.call.value
                  return (
                    bytes.length !== 6 ||
                    bytes[0] !== pallet ||
                    bytes[1] !== method ||
                    new DataView(
                      bytes.buffer,
                      bytes.byteOffset,
                      bytes.byteLength,
                    ).getUint32(2, true) !== index
                  )
                },
              )
            return {
              name,
              invalid,
              count: invalid.count(`${name} invalid alarms`),
            }
          },
        )
        return computed("referendum scheduler alarms", () => {
          const count = instances.reduce(
            (total, instance) => total + instance.count.get(),
            0,
          )
          return expect(count).toEqual(0, () => ({
            details: {
              count,
              truncated: count > sampleLimit,
              referenda: instances
                .values()
                .flatMap(({ name, invalid }) =>
                  [...invalid.keys()]
                    .map(([index]) => index)
                    .sort((a, b) => a - b)
                    .values()
                    .map((index) => ({ pallet: name, index })),
                )
                .take(sampleLimit)
                .toArray(),
            },
          }))
        })
      },
    }
  },
)
