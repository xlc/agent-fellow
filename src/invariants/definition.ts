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

export type InvariantLevel = "warning" | "error"

type InvariantSpec = {
  revision: string
  /** Restrict execution to these chains even when a module is configured elsewhere. */
  chains?: readonly [Hex, ...Hex[]]
  needsExecutionRuntime?: boolean
  declare(
    runtime: RuntimeContext,
    codecs: StorageCodecs,
  ): Declaration | Extract<Unavailable, { kind: "unsupported" }>
}

export type InvariantDefinition = InvariantSpec & { level: InvariantLevel }

export function defineInvariant(
  level: InvariantLevel,
  spec: InvariantSpec,
): InvariantDefinition {
  const { revision, needsExecutionRuntime, chains, declare } = spec
  idSchema.parse(revision)
  if (level !== "warning" && level !== "error")
    throw new Error("Invalid invariant level")
  if (typeof declare !== "function")
    throw new Error("Missing invariant declaration")
  return {
    level,
    revision,
    needsExecutionRuntime,
    chains:
      chains === undefined
        ? undefined
        : [
            hashSchema.parse(chains[0]),
            ...chains.slice(1).map((hash) => hashSchema.parse(hash)),
          ],
    declare: declare.bind(spec),
  }
}

export type LoadedInvariant = {
  reference: Reference
  definition: InvariantDefinition
}

export type InvariantGroup = Readonly<Record<string, InvariantDefinition>>

export function invariantId(name: string) {
  return idSchema.parse(
    name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`),
  )
}

export async function loadInvariantGroup(path: string) {
  const { default: exported }: { default: InvariantGroup } = await import(
    pathToFileURL(path).href
  )
  if (!exported || typeof exported !== "object" || Array.isArray(exported))
    throw new Error("Invariant module must default-export an object of checks")
  const group = new Map<string, InvariantDefinition>()
  for (const [name, definition] of Object.entries(exported)) {
    const id = invariantId(name)
    if (group.has(id)) throw new Error(`Duplicate invariant ID ${id} in module`)
    group.set(id, defineInvariant(definition.level, definition))
  }
  if (group.size === 0) throw new Error("Invariant module has no checks")
  return group
}

export async function loadInvariants(
  config: MonitorConfig,
): Promise<LoadedInvariant[]> {
  const paths = new Set(config.invariants.map(({ module }) => module))
  const groups = new Map(
    await Promise.all(
      [...paths].map(
        async (path) => [path, await loadInvariantGroup(path)] as const,
      ),
    ),
  )
  return config.invariants.map((reference) => {
    const definition = groups.get(reference.module)?.get(reference.id)
    if (!definition)
      throw new Error(`Invariant ${reference.id} is missing from its module`)
    return { reference, definition }
  })
}
