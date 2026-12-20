import type { StorageCodecs } from "../chain/codecs.ts"
import type { Hex, StorageAddress, WatchPlan } from "../chain/source.ts"
import { runtimeIdentity } from "../db/state-types.ts"
import type { StoragePrefix } from "../monitor/prefix-index.ts"
import type { Value } from "../reactive/computed.ts"
import type { BranchStorage, ValueDescriptor } from "../reactive/storage.ts"
import type { JsonValue } from "../types.ts"
import {
  type CheckContext,
  defineInvariant,
  type InvariantDefinition,
  type InvariantLevel,
  type RuntimeContext,
  type SelectionContext,
  type Unavailable,
} from "./definition.ts"
import type { Assertion } from "./expect.ts"

export type Evaluate = (settings: () => JsonValue | undefined) => Assertion
type GuardDecision = (Unavailable | { kind: "ready" }) & {
  observation?: JsonValue
}

export type CheckProfile = Pick<
  InvariantDefinition,
  "chains" | "needsExecutionRuntime"
> & {
  revision?: string
  guard?(
    runtime: RuntimeContext,
    codecs: StorageCodecs,
  ): {
    controls: WatchPlan
    select(context: SelectionContext): GuardDecision
  }
}

/** Declare the same resolved values and map ranges that the check reads. */
export function watchPlan(
  ...inputs: (ValueDescriptor<unknown> | StoragePrefix)[]
): WatchPlan {
  const keys: StorageAddress[] = []
  const mainTriePrefixes: Hex[] = []
  const childTriePrefixes: { childTrie: Hex; prefix: Hex }[] = []
  for (const input of inputs) {
    if ("address" in input) {
      keys.push(input.address)
      continue
    }
    const { childTrie, prefix } = input
    if (childTrie === null) mainTriePrefixes.push(prefix)
    else childTriePrefixes.push({ childTrie, prefix })
  }
  return { keys, mainTriePrefixes, childTriePrefixes }
}

type StorageReads = {
  value<T>(descriptor: ValueDescriptor<T> & { whenMissing(): T }): () => T
  sum(
    name: string,
    prefix: Hex,
    decode: (raw: Uint8Array) => bigint,
  ): () => bigint
}

function planReads(setup: (reads: StorageReads) => Evaluate) {
  const keys: StorageAddress[] = []
  const mainTriePrefixes: Hex[] = []
  const bindings: ((storage: BranchStorage) => void)[] = []
  let phase: "setup" | "idle" | "evaluating" = "setup"

  function input<T>(bind: (storage: BranchStorage) => Value<T>) {
    if (phase !== "setup")
      throw new Error("Register storage reads before evaluation")
    let reading: Value<T> | undefined
    bindings.push((storage) => {
      reading = bind(storage)
    })
    return () => {
      if (phase !== "evaluating" || !reading)
        throw new Error("Read storage inside the evaluation function")
      return reading.get()
    }
  }

  const evaluate = setup({
    value(descriptor) {
      const read = input((storage) => storage.value(descriptor))
      keys.push(descriptor.address)
      return read
    },
    sum(name, prefix, decode) {
      const read = input((storage) =>
        storage.sumValues(name, { childTrie: null, prefix }, decode),
      )
      mainTriePrefixes.push(prefix)
      return read
    },
  })
  phase = "idle"

  return {
    data: { keys, mainTriePrefixes },
    bind(storage: BranchStorage): Evaluate {
      for (const bind of bindings) bind(storage)
      return (settings) => {
        phase = "evaluating"
        try {
          return evaluate(settings)
        } finally {
          phase = "idle"
        }
      }
    },
  }
}

export function defineStorageCheck(
  level: InvariantLevel,
  profile: CheckProfile,
  setup: (
    reads: StorageReads,
    runtime: RuntimeContext,
    codecs: StorageCodecs,
  ) => Evaluate,
): InvariantDefinition {
  return defineProfiledCheck(level, profile, (runtime, codecs) => {
    const reads = planReads((reads) => setup(reads, runtime, codecs))
    return {
      data: reads.data,
      build({ storage, computed }, settings) {
        const evaluate = reads.bind(storage)
        return computed("assertion", () => evaluate(settings))
      },
    }
  })
}

export function defineProfiledCheck(
  level: InvariantLevel,
  profile: CheckProfile,
  declare: (
    runtime: RuntimeContext,
    codecs: StorageCodecs,
  ) => {
    data: WatchPlan
    build(
      context: CheckContext,
      settings: () => JsonValue | undefined,
    ): Value<Assertion>
  },
): InvariantDefinition {
  return defineInvariant(level, {
    revision: profile.revision ?? "1",
    chains: profile.chains,
    needsExecutionRuntime: profile.needsExecutionRuntime,
    declare(runtime, codecs) {
      const installed = runtimeIdentity(runtime.installed)
      const execution = runtime.execution && runtimeIdentity(runtime.execution)
      const key =
        profile.needsExecutionRuntime && execution !== installed
          ? `${installed}/${execution ?? "unavailable"}`
          : installed
      const guard = profile.guard?.(runtime, codecs)
      const { data, build } = declare(runtime, codecs)
      return {
        controls: guard?.controls ?? { keys: [], mainTriePrefixes: [] },
        data,
        select(context) {
          const decision = guard?.select(context)
          if (decision && decision.kind !== "ready") return decision
          return {
            kind: "run",
            observation: decision?.observation,
            key,
            build(scope) {
              return build(scope, () => context.settings.get().settings)
            },
          }
        },
      }
    },
  })
}
