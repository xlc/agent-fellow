import { expect, test } from "bun:test"
import {
  explain,
  rawDependencies,
  type TracedValue,
} from "../../src/reactive/computed.ts"
import type { CheckOutcome } from "../../src/types.ts"
import {
  accounts,
  change,
  codec,
  coverage,
  idKey,
  mount,
  result,
  row,
  settled,
  setup,
} from "./fixture.ts"

test("explains the current SDK reads, including absent keys, prefix membership, and selector inputs", () => {
  const sdk = setup([row(2, 2), change("0xbb", 0)])
  const spec = sdk.input("runtime", "runtime code", "stable")
  const config = sdk.input("configuration", "use branch", true)
  let root: TracedValue<CheckOutcome> | undefined
  let select: TracedValue<string> | undefined
  settled(
    sdk.settle(
      coverage,
      () => {},
      () => {
        const selector = sdk.control({
          keys: [change("0xbb", 0)],
          mainTriePrefixes: [],
        })
        const control = selector.storage.value({
          address: change("0xbb", 0),
          codec,
        })
        select = selector.computed(
          "selector",
          () => `${spec.get()}:${control.get()}`,
        )
        expect(select.get()).toBe("stable:0")
        mount(sdk, "root", (ctx) => {
          const map = ctx.storage.map(accounts)
          const sum = map.sum("balances", BigInt)
          root = ctx.computed("root", () => {
            if (!config.get()) return result("disabled")
            return result(`${sum.get()}:${map.get(7)}`)
          })
          return root
        })
      },
    ),
  )
  if (!root || !select) throw new Error("Missing test graph")
  const traced = rawDependencies(root)
  expect(traced.truncated).toBe(false)
  expect(traced.inputs).toEqual(
    expect.arrayContaining([
      { kind: "configuration", name: "use branch" },
      { kind: "prefix", prefix: { childTrie: null, prefix: "0xaa" } },
      { kind: "address", address: { childTrie: null, key: idKey(2) } },
      { kind: "address", address: { childTrie: null, key: idKey(7) } },
    ]),
  )
  expect(rawDependencies(select).inputs).toEqual([
    { kind: "runtime", name: "runtime code" },
    { kind: "address", address: { childTrie: null, key: "0xbb" } },
  ])
  settled(sdk.settle(coverage, () => config.set(false)))
  expect(rawDependencies(root).inputs).toEqual([
    { kind: "configuration", name: "use branch" },
  ])
  sdk.dispose()
})

test("bounds visits on a large graph with a partial result marker", () => {
  const sdk = setup(Array.from({ length: 500 }, (_, key) => row(key, 1)))
  let root: TracedValue<CheckOutcome> | undefined
  settled(
    sdk.settle(
      coverage,
      () => {},
      () => {
        mount(sdk, "root", (ctx) => {
          const sum = ctx.storage.map(accounts).sum("sum", BigInt)
          root = ctx.computed("root", () => result(sum.get()))
          return root
        })
      },
    ),
  )
  if (!root) throw new Error("Missing test graph")
  const trace = explain(root, { nodes: 100, edges: 12 })
  expect(trace.truncated).toBe(true)
  expect(trace.visitedEdges).toBe(12)
  expect(trace.nodes.length).toBeLessThan(15)
  expect(rawDependencies(root, { nodes: 4 }).truncated).toBe(true)
  sdk.dispose()
})
