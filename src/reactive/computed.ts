import { computed, onBecomeUnobserved } from "mobx"
import {
  type Dependency,
  Derivation,
  operator,
  rawDependencies as raw,
  type TraceLimits,
  explain as trace,
} from "./provenance.ts"
import type { Scope } from "./scope.ts"

export interface Value<T> {
  get(): T
}

export type Attempt<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: unknown }

export function attempt<T>(get: () => T): Attempt<T> {
  try {
    return { ok: true, value: get() }
  } catch (error) {
    return { ok: false, error }
  }
}

export function unwrap<T>(state: Attempt<T>): T {
  if (!state.ok) throw state.error
  return state.value
}

export function sameAttempt<T>(
  left: Attempt<T> | undefined,
  right: Attempt<T> | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right
  if (left.ok) return right.ok && Object.is(left.value, right.value)
  return !right.ok && Object.is(left.error, right.error)
}

export class TracedValue<T> implements Value<T> {
  constructor(
    readonly scope: Scope,
    readonly dependency: Dependency,
    private readonly read: () => T,
  ) {}
  get(): T {
    this.scope.assertReadable()
    this.scope.work.trace.read(this.dependency)
    return this.read()
  }
}

export function namedComputed<T>(
  scope: Scope,
  name: string,
  evaluate: () => T,
): TracedValue<T> {
  scope.assertActive()
  const node = new Derivation(name, operator(scope, false))
  const work = scope.work
  const value = computed(() => work.trace.track(node, evaluate), { name })
  const removeListener =
    scope.kind === "branch"
      ? onBecomeUnobserved(value, () => work.trace.clear(node))
      : undefined
  scope.own(() => {
    removeListener?.()
    work.trace.clear(node)
  })
  return new TracedValue(scope, node, () => value.get())
}

export function explain(value: Value<unknown>, limits?: TraceLimits) {
  return trace(dependencyOf(value), limits)
}

export function rawDependencies(value: Value<unknown>, limits?: TraceLimits) {
  return raw(dependencyOf(value), limits)
}

function dependencyOf(value: Value<unknown>): Dependency {
  if (!(value instanceof TracedValue)) throw new Error("Expected an SDK value")
  value.scope.assertActive()
  return value.dependency
}
