import type { Hex, StorageChange, WatchPlan } from "../../src/chain/source.ts"
import { StateStore } from "../../src/monitor/state-store.ts"
import type { Value } from "../../src/reactive/computed.ts"
import { ReactiveSdk, type Settlement } from "../../src/reactive/settle.ts"
import type { MapDescriptor } from "../../src/reactive/storage.ts"
import type { CheckOutcome } from "../../src/types.ts"

export const full: WatchPlan = { keys: [], mainTriePrefixes: ["0x"] }
export const blockHash: Hex = "0x01"
export const coverage = { blockHash, covered: full }
export const codec = {
  identity: "fixture byte",
  decode(raw: Uint8Array) {
    if (raw.length !== 1) throw new Error("Invalid fixture value")
    return raw[0] ?? 0
  },
}
export const accounts: MapDescriptor<number, number> = {
  prefix: "0xaa",
  childTrie: null,
  codec,
  encode: (id) => idKey(id),
  decodeKey: (encoded) => Number.parseInt(encoded.slice(4), 16),
}
export function idKey(id: number): Hex {
  return `0xaa${id.toString(16).padStart(4, "0")}`
}
export function row(id: number, value: number | null): StorageChange {
  return change(idKey(id), value)
}
export function change(key: Hex, value: number | null): StorageChange {
  return {
    key,
    childTrie: null,
    value: value === null ? null : Uint8Array.of(value),
  }
}
export function setup(rows: Iterable<StorageChange> = []) {
  const raw = new StateStore(rows)
  return new ReactiveSdk(raw)
}
export function settled<T>(result: Settlement<T>) {
  if (result.kind === "shared-failure") throw result.error
  return result
}
export function result(value: number | bigint | string): CheckOutcome {
  return { kind: "evaluated", status: "ok", message: String(value) }
}
export function mount(
  sdk: ReactiveSdk,
  id: string,
  build: (ctx: ReturnType<ReactiveSdk["branch"]>) => Value<CheckOutcome>,
) {
  const ctx = sdk.branch(full)
  sdk.observeResult(ctx.scope, id, build(ctx))
  return ctx
}
