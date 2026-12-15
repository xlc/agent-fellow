import type { StorageAddress } from "../chain/source.ts"
import type { StoragePrefix } from "../monitor/prefix-index.ts"
import type { Scope } from "./scope.ts"

export type Input =
  | { kind: "address"; address: StorageAddress }
  | { kind: "prefix"; prefix: StoragePrefix }
  | { kind: "runtime" | "block" | "configuration"; name: string }

export type Operator = {
  readonly scope: Scope
  readonly incremental: boolean
  readonly dependencies: Map<Operator, number>
}

export type Dependency = {
  readonly name: string
  readonly operator?: Operator
  readonly input?: Input
  readonly links?: () => Iterable<Dependency>
}

export class Derivation implements Dependency {
  reads = new Set<Dependency>()
  constructor(
    readonly name: string,
    readonly operator?: Operator,
  ) {}
  links = () => this.reads
}

export function operator(scope: Scope, incremental = true): Operator {
  return { scope, incremental, dependencies: new Map() }
}

/** SDK boundary links are for provenance and incremental cycle detection. MobX tracks invalidation. */
export class Provenance {
  #current: Set<Dependency> | undefined
  readonly #added = new Map<Operator, Set<Operator>>()

  read(node: Dependency): void {
    this.#current?.add(node)
  }

  track<T>(node: Derivation, fn: () => T): T {
    const parent = this.#current
    const reads = new Set<Dependency>()
    this.#current = reads
    try {
      return fn()
    } finally {
      this.#current = parent
      this.#replace(node, reads)
    }
  }

  clear(node: Derivation): void {
    this.#replace(node, new Set())
  }

  link(owner: Operator, target: Operator): void {
    const count = owner.dependencies.get(target) ?? 0
    if (count === 0) {
      const links = this.#added.get(owner) ?? new Set()
      links.add(target)
      this.#added.set(owner, links)
    }
    owner.dependencies.set(target, count + 1)
  }

  checkCycles(): void {
    for (const [owner, targets] of this.#added) {
      for (const target of targets) {
        if (
          owner.dependencies.has(target) &&
          closesIncrementalCycle(owner, target)
        )
          owner.scope.reject("cycle")
      }
    }
    this.#added.clear()
  }

  discardPendingLinks(): void {
    this.#added.clear()
  }

  #replace(node: Derivation, next: Set<Dependency>): void {
    const owner = node.operator
    if (owner) {
      for (const old of node.reads) {
        const target = old.operator
        if (!target || next.has(old)) continue
        const count = owner.dependencies.get(target) ?? 0
        if (count <= 1) owner.dependencies.delete(target)
        else owner.dependencies.set(target, count - 1)
      }
      for (const added of next) {
        const target = added.operator
        if (target && !node.reads.has(added)) this.link(owner, target)
      }
    }
    node.reads = next
  }
}

function closesIncrementalCycle(owner: Operator, target: Operator): boolean {
  const pending = [{ node: target, incremental: owner.incremental }]
  const visited = new Map<Operator, boolean>()
  while (pending.length) {
    const item = pending.pop()
    if (!item) break
    const { node } = item
    const incremental = item.incremental || node.incremental
    if (node === owner && incremental) return true
    const seen = visited.get(node)
    if (seen === true || seen === incremental) continue
    visited.set(node, incremental)
    for (const next of node.dependencies.keys())
      pending.push({ node: next, incremental })
  }
  return false
}

export type TraceLimits = { readonly nodes?: number; readonly edges?: number }
type Explanation = {
  readonly nodes: readonly {
    readonly id: number
    readonly name: string
    readonly input?: Input
  }[]
  readonly edges: readonly (readonly [from: number, to: number])[]
  readonly visitedEdges: number
  readonly truncated: boolean
}

export function explain(
  root: Dependency,
  limits: TraceLimits = {},
): Explanation {
  const maxNodes = positiveLimit(limits.nodes, 100)
  const maxEdges = positiveLimit(limits.edges, 200)
  const nodes: { id: number; name: string; input?: Input }[] = []
  const edges: [number, number][] = []
  const indexes = new Map<Dependency, number>()
  const pending: Dependency[] = []
  const add = (node: Dependency): number => {
    const id = nodes.length
    indexes.set(node, id)
    nodes.push({ id, name: node.name, input: node.input })
    pending.push(node)
    return id
  }
  let visitedEdges = 0
  let truncated = false
  add(root)
  walk: for (const node of pending) {
    const from = indexes.get(node)
    if (from === undefined || !node.links) continue
    for (const link of node.links()) {
      if (visitedEdges === maxEdges) {
        truncated = true
        break walk
      }
      visitedEdges++
      const existing = indexes.get(link)
      if (existing === undefined && nodes.length === maxNodes) {
        truncated = true
        break walk
      }
      edges.push([from, existing ?? add(link)])
    }
  }
  return { nodes, edges, visitedEdges, truncated }
}

function positiveLimit(limit: number | undefined, fallback: number): number {
  if (limit === undefined) return fallback
  if (!Number.isSafeInteger(limit) || limit <= 0)
    throw new RangeError("Trace limits must be positive integers")
  return limit
}

export function rawDependencies(
  root: Dependency,
  limits?: TraceLimits,
): {
  readonly inputs: readonly Input[]
  readonly truncated: boolean
} {
  const graph = explain(root, limits)
  const inputs = new Map<string, Input>()
  for (const { input } of graph.nodes) {
    if (input) inputs.set(JSON.stringify(input), input)
  }
  return { inputs: [...inputs.values()], truncated: graph.truncated }
}
