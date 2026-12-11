import { pathToFileURL } from "node:url"
import type { StorageCodecs } from "../chain/codecs.ts"
import type { Hex, RuntimeDescriptor, WatchPlan } from "../chain/source.ts"
import type { MonitorConfig } from "../config.ts"
import type { Value } from "../reactive/computed.ts"
import type { ReactiveSdk } from "../reactive/settle.ts"
import type { ControlStorage } from "../reactive/storage.ts"
import {
  type CheckOutcome,
  hashSchema,
  idSchema,
  type JsonValue,
} from "../types.ts"
import type { Assertion } from "./expect.ts"

type Reference = MonitorConfig["invariants"][number]

export type RuntimeContext = {
  genesis: Hex
  installed: RuntimeDescriptor
  execution: RuntimeDescriptor | null
}

export type CheckContext = Pick<
  ReturnType<ReactiveSdk["branch"]>,
  "storage" | "computed"
>
export type Unavailable = Extract<
  CheckOutcome,
  { kind: "deferred" | "unsupported" }
>

export type Selection = (
  | Unavailable
  | {
      kind: "run"
      key: string
      build(context: CheckContext): Value<Assertion>
    }
) & { observation?: JsonValue }

export type SelectionContext = {
  runtime: Value<RuntimeContext>
  settings: Value<Reference>
  storage: ControlStorage
  previous: JsonValue | null
  observedAt: number
  blockNumber: number
  continuous: boolean
}

export type Declaration = {
  /** All raw data needed by this profile's stable and transitional branches. */
  data: WatchPlan
  controls: WatchPlan
  select(context: SelectionContext): Selection
}

export type InvariantMetadata = {
  id: string
  message: string
  level: "warning" | "error"
}

export type InvariantDefinition = InvariantMetadata & {
  revision: string
  /** Restrict execution to these chains even when a module is configured elsewhere. */
  chains?: readonly [Hex, ...Hex[]]
  needsExecutionRuntime?: boolean
  declare(
    runtime: RuntimeContext,
    codecs: StorageCodecs,
  ): Declaration | Extract<Unavailable, { kind: "unsupported" }>
}

export function defineInvariant(
  definition: InvariantDefinition,
): InvariantDefinition {
  idSchema.parse(definition.id)
  idSchema.parse(definition.revision)
  if (typeof definition.message !== "string" || !definition.message.trim())
    throw new Error("Missing invariant message")
  if (definition.level !== "warning" && definition.level !== "error")
    throw new Error("Invalid invariant level")
  if (typeof definition.declare !== "function")
    throw new Error("Missing invariant declaration")
  if (definition.chains === undefined) return definition
  const [first, ...rest] = definition.chains
  return {
    id: definition.id,
    message: definition.message,
    level: definition.level,
    revision: definition.revision,
    needsExecutionRuntime: definition.needsExecutionRuntime,
    chains: [
      hashSchema.parse(first),
      ...rest.map((hash) => hashSchema.parse(hash)),
    ],
    declare: definition.declare.bind(definition),
  }
}

export type LoadedInvariant = {
  reference: Reference
  definition: InvariantDefinition
}

export async function loadInvariants(
  config: MonitorConfig,
): Promise<LoadedInvariant[]> {
  const paths = new Set(config.invariants.map(({ module }) => module))
  const groups = new Map(
    await Promise.all(
      [...paths].map(async (path) => {
        const { default: exported } = await import(pathToFileURL(path).href)
        if (!Array.isArray(exported) || exported.length === 0)
          throw new Error("Invariant module must export a nonempty group")
        const group = new Map<string, InvariantDefinition>()
        for (const item of exported) {
          const definition = defineInvariant(item)
          if (group.has(definition.id))
            throw new Error(`Duplicate invariant ID ${definition.id} in module`)
          group.set(definition.id, definition)
        }
        return [path, group] as const
      }),
    ),
  )
  return config.invariants.map((reference) => {
    const definition = groups.get(reference.module)?.get(reference.id)
    if (!definition)
      throw new Error(`Invariant ${reference.id} is missing from its module`)
    return { reference, definition }
  })
}
