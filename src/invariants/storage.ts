import type { StorageCodecs } from "../chain/codecs.ts"
import type { Hex, StorageAddress, WatchPlan } from "../chain/source.ts"
import { runtimeIdentity } from "../db/state-types.ts"
import type { Value } from "../reactive/computed.ts"
import type { BranchStorage } from "../reactive/storage.ts"
import type { CheckResult, JsonValue } from "../types.ts"
import {
  defineInvariant,
  type InvariantDefinition,
  type RuntimeContext,
  type SelectionContext,
  type Unavailable,
} from "./definition.ts"
import type { StorageEntry } from "./papi-storage.ts"

type BoundInput<T> = ({ address: StorageAddress } | { prefix: Hex }) & {
  bind(storage: BranchStorage, name: string): Value<T>
}

type StorageInput<T> = (
  runtime: RuntimeContext,
  codecs: StorageCodecs,
) => BoundInput<T>

type AnyEntry = StorageEntry<readonly unknown[], unknown>
type Args<T extends AnyEntry> = ReturnType<T["args"]["dec"]>
type Decoded<T extends AnyEntry> = ReturnType<
  ReturnType<T["resolve"]>["decode"]
>
type KeyOptions<T extends AnyEntry> =
  [] extends Args<T> ? { args?: Args<T> } : { args: Args<T> }

export function storageValue<T extends AnyEntry>(
  source: T,
  options: KeyOptions<T> & { fallback: Decoded<T> },
): StorageInput<Decoded<T>>
export function storageValue<T extends AnyEntry>(
  source: T,
  ...options: [] extends Args<T>
    ? [options?: KeyOptions<T> & { fallback?: never }]
    : [options: KeyOptions<T> & { fallback?: never }]
): StorageInput<Decoded<T> | undefined>
export function storageValue(
  source: AnyEntry,
  options?: { args?: readonly unknown[]; fallback?: unknown },
): StorageInput<unknown> {
  return (runtime, codecs) => {
    const codec = source.resolve(runtime, codecs)
    const address = {
      childTrie: null,
      key: codec.key(...(options?.args ?? [])),
    }
    return {
      address,
      bind(storage) {
        return storage.value({
          address,
          codec,
          whenMissing: () => options?.fallback,
        })
      },
    }
  }
}

export function storageSum<Args extends readonly [unknown, ...unknown[]], T>(
  source: StorageEntry<Args, T>,
  project: (value: NoInfer<T>) => bigint,
): StorageInput<bigint> {
  return (runtime, codecs) => {
    const codec = source.resolve(runtime, codecs)
    const prefix = codec.prefix()
    return {
      prefix,
      bind(storage, name) {
        return storage.sumValues(name, { childTrie: null, prefix }, (raw) =>
          project(codec.decode(raw)),
        )
      },
    }
  }
}

type GuardDecision = (Unavailable | { kind: "ready" }) & {
  observation?: JsonValue
}

type Guard = {
  controls: WatchPlan
  select(context: SelectionContext): GuardDecision
}

const ready: GuardDecision = { kind: "ready" }

export function defineStorageInvariant<T extends Record<string, unknown>>(
  definition: {
    id: string
    revision?: string
    chains?: InvariantDefinition["chains"]
    needsExecutionRuntime?: boolean
    storage: { [K in keyof T]: StorageInput<T[K]> }
    guard?(runtime: RuntimeContext, codecs: StorageCodecs): Guard
  },
  evaluate: (values: T) => CheckResult,
): InvariantDefinition {
  const { id, revision = "1", chains, needsExecutionRuntime } = definition
  return defineInvariant({
    id,
    revision,
    chains,
    needsExecutionRuntime,
    declare(runtime, codecs) {
      const guard = definition.guard?.(runtime, codecs)
      const inputs = Reflect.ownKeys(definition.storage).map((name) => {
        const input = definition.storage[name as keyof T]
        return [name, input(runtime, codecs)] as const
      })
      const data = {
        keys: [] as StorageAddress[],
        mainTriePrefixes: [] as Hex[],
      }
      for (const [, input] of inputs) {
        if ("address" in input) data.keys.push(input.address)
        else data.mainTriePrefixes.push(input.prefix)
      }
      const key = runtimeIdentity(runtime.installed)
      return {
        controls: guard?.controls ?? { keys: [], mainTriePrefixes: [] },
        data,
        select(context) {
          const decision: GuardDecision = guard?.select(context) ?? ready
          if (decision.kind !== "ready") return decision
          return {
            kind: "run",
            observation: decision.observation,
            key,
            build({ storage, computed }) {
              const reads = inputs.map(
                ([name, input]) =>
                  [name, input.bind(storage, String(name))] as const,
              )
              return computed(id, () => {
                // Binding preserves each input name and its return type.
                const values = Object.fromEntries(
                  reads.map(([name, value]) => [name, value.get()]),
                ) as T
                return { ...evaluate(values), kind: "evaluated" }
              })
            },
          }
        },
      }
    },
  })
}
