import type { StorageCodecs } from "../chain/codecs.ts"
import type { Hex, StorageAddress, WatchPlan } from "../chain/source.ts"
import { runtimeIdentity } from "../db/state-types.ts"
import type { Value } from "../reactive/computed.ts"
import type { BranchStorage, ValueDescriptor } from "../reactive/storage.ts"
import type { CheckOutcome, JsonValue } from "../types.ts"
import {
  defineInvariant,
  type InvariantDefinition,
  type RuntimeContext,
  type SelectionContext,
  type Unavailable,
} from "./definition.ts"

export type Finding = {
  message: string
  condition?: string
  details?: JsonValue
  status?: "warning" | "error"
}
export type Evaluate = () => Finding | string | undefined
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

function outcome(finding: ReturnType<Evaluate>): CheckOutcome {
  if (finding === undefined) return { kind: "evaluated", status: "ok" }
  if (typeof finding === "string")
    return { kind: "evaluated", status: "error", message: finding }
  return { ...finding, kind: "evaluated", status: finding.status ?? "error" }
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
    bind(storage: BranchStorage) {
      for (const bind of bindings) bind(storage)
      return () => {
        phase = "evaluating"
        try {
          return outcome(evaluate())
        } finally {
          phase = "idle"
        }
      }
    },
  }
}

export function defineStorageCheck(
  id: string,
  profile: CheckProfile,
  setup: (
    reads: StorageReads,
    runtime: RuntimeContext,
    codecs: StorageCodecs,
  ) => Evaluate,
): InvariantDefinition {
  return defineInvariant({
    id,
    revision: profile.revision ?? "1",
    chains: profile.chains,
    needsExecutionRuntime: profile.needsExecutionRuntime,
    declare(runtime, codecs) {
      const guard = profile.guard?.(runtime, codecs)
      const reads = planReads((reads) => setup(reads, runtime, codecs))
      return {
        controls: guard?.controls ?? { keys: [], mainTriePrefixes: [] },
        data: reads.data,
        select(context) {
          const decision = guard?.select(context)
          if (decision && decision.kind !== "ready") return decision
          return {
            kind: "run",
            observation: decision?.observation,
            key: runtimeIdentity(runtime.installed),
            build({ storage, computed }) {
              return computed(id, reads.bind(storage))
            },
          }
        },
      }
    },
  })
}
