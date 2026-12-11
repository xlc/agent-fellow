import { expect, test } from "bun:test"
import {
  accounts,
  coverage,
  mount,
  result,
  row,
  settled,
  setup,
} from "./fixture.ts"

const failed = {
  kind: "execution-error",
  message: "Invariant execution failed",
} as const

test("reports failed values, contributions and unknown membership to dependent checks", () => {
  const sdk = setup([row(1, 2), row(2, 0)])
  const mode = sdk.input("configuration", "failure mode", "none")
  const actual = settled(
    sdk.settle(
      coverage,
      () => {},
      () => {
        const ctx = sdk.branch(coverage.covered)
        const source = ctx.storage.map(accounts)
        const mapped = source.map("mapped", (value) => {
          if (value === 0 && mode.get() === "value")
            throw new Error("failed map")
          return value
        })
        const filtered = source.filter("filtered", (value) => {
          if (value === 0 && mode.get() === "membership")
            throw new Error("failed filter")
          return true
        })
        const sum = mapped.sum("sum", (value) => {
          if (value === 0 && mode.get() === "contribution")
            throw new Error("failed contribution")
          return BigInt(value)
        })
        const mapSize = mapped.count("mapped count")
        const filterSize = filtered.count("filtered count")
        sdk.observeResult(
          ctx.scope,
          "sum",
          ctx.computed("sum result", () => result(sum.get())),
        )
        sdk.observeResult(
          ctx.scope,
          "map size",
          ctx.computed("map size result", () => result(mapSize.get())),
        )
        sdk.observeResult(
          ctx.scope,
          "filter size",
          ctx.computed("filter size result", () => result(filterSize.get())),
        )
        sdk.observeResult(
          ctx.scope,
          "single",
          ctx.computed("single result", () => result(mapped.get(1) ?? -1)),
        )
      },
    ),
  )
  expect(actual.outcomes.get("sum")).toEqual(result(2n))
  for (const failure of ["value", "membership", "contribution"]) {
    const outcomes = settled(
      sdk.settle(coverage, () => mode.set(failure)),
    ).outcomes
    expect(outcomes.get("single")).toEqual(result(2))
    expect(outcomes.get("map size")).toEqual(result(2))
    expect(outcomes.get("sum")).toEqual(
      failure === "membership" ? result(2n) : failed,
    )
    expect(outcomes.get("filter size")).toEqual(
      failure === "membership" ? failed : result(2),
    )
  }
  expect(
    settled(sdk.settle(coverage, () => mode.set("none"))).outcomes,
  ).toEqual(actual.outcomes)
  expect(
    settled(sdk.settle(coverage, () => mode.set("membership"))).outcomes.get(
      "filter size",
    ),
  ).toEqual(failed)
  const deleted = settled(
    sdk.settle(coverage, () => sdk.raw.applyTransition([row(2, null)])),
  )
  expect(deleted.outcomes.get("filter size")).toEqual(result(1))
  sdk.dispose()
})

test("key iteration tracks raw membership without decoding values", () => {
  const invalid = { ...row(2, 0), value: new Uint8Array() }
  const sdk = setup([row(1, 2), invalid])
  try {
    const initial = settled(
      sdk.settle(
        coverage,
        () => {},
        () => {
          mount(sdk, "keys", (ctx) => {
            const rows = ctx.storage.map(accounts)
            return ctx.computed("stored keys", () =>
              result(
                [...rows.keys()].sort((left, right) => left - right).join(","),
              ),
            )
          })
        },
      ),
    )
    expect(initial.outcomes.get("keys")).toEqual(result("1,2"))
    const repaired = settled(
      sdk.settle(coverage, () => sdk.raw.applyTransition([row(2, 3)])),
    )
    expect(repaired.outcomes.get("keys")).toEqual(result("1,2"))
    const replaced = settled(
      sdk.settle(coverage, () =>
        sdk.raw.applyTransition([row(1, null), row(3, 4)]),
      ),
    )
    expect(replaced.outcomes.get("keys")).toEqual(result("2,3"))
    expect(sdk.counters.decodes).toBe(0)
  } finally {
    sdk.dispose()
  }
})

test("shares compatible decodes and releases observations when the final branch leaves", () => {
  const sdk = setup([row(1, 4)])
  let dropFirst: (() => void) | undefined
  let dropSecond: (() => void) | undefined
  let dropIncompatible: (() => void) | undefined
  const alternate = {
    ...accounts,
    codec: { ...accounts.codec, identity: "other layout", decode: () => 14 },
  }
  const build = (id: string, descriptor = accounts) =>
    mount(sdk, id, (ctx) => {
      const sum = ctx.storage.map(descriptor).sum("sum", BigInt)
      return ctx.computed("result", () => result(sum.get()))
    })
  const state = settled(
    sdk.settle(
      coverage,
      () => {},
      () => {
        dropFirst = build("first").dispose
        dropSecond = build("second").dispose
        dropIncompatible = build("incompatible", alternate).dispose
      },
    ),
  )
  expect(sdk.counters.decodes).toBe(2)
  expect(sdk.counters.decodedViews).toBe(2)
  expect(sdk.counters.activePrefixes).toBe(1)
  expect(state.outcomes.get("incompatible")).toEqual(result(14n))
  expect(sdk.counters.slots).toBe(3)
  const changed = settled(
    sdk.settle(coverage, () => sdk.raw.applyTransition([row(1, 9)])),
  )
  expect(changed.outcomes.get("first")).toEqual(result(9n))
  expect(changed.outcomes.get("second")).toEqual(result(9n))
  expect(changed.outcomes.get("incompatible")).toEqual(result(14n))
  expect(sdk.counters.decodes).toBe(4)
  settled(
    sdk.settle(
      coverage,
      () => {},
      () => {
        dropFirst?.()
        dropIncompatible?.()
      },
    ),
  )
  expect(sdk.counters.decodedViews).toBe(1)
  expect(sdk.counters.activePrefixes).toBe(1)
  expect(sdk.counters.slots).toBe(1)
  settled(
    sdk.settle(
      coverage,
      () => {},
      () => dropSecond?.(),
    ),
  )
  for (let index = 0; index < 20; index++) {
    let drop: (() => void) | undefined
    const invalid = { ...row(1, null), value: new Uint8Array() }
    const bad = settled(
      sdk.settle(
        coverage,
        () => sdk.raw.applyTransition([invalid]),
        () => {
          drop = build("failed").dispose
        },
      ),
    )
    expect(bad.outcomes.get("failed")).toEqual(failed)
    const gone = settled(
      sdk.settle(
        coverage,
        () => sdk.raw.applyTransition([row(1, null)]),
        () => drop?.(),
      ),
    )
    expect(gone.outcomes.size).toBe(0)
    expect(sdk.counters).toMatchObject({
      activePrefixes: 0,
      decodedViews: 0,
      slots: 0,
      atoms: 0,
      queuedJobs: 0,
    })
  }
  sdk.dispose()
})

test("rebuilds a reducer after arithmetic fails and its input changes", () => {
  const sdk = setup([row(1, 2), row(2, 3)])
  settled(
    sdk.settle(
      coverage,
      () => {},
      () => {
        mount(sdk, "total", (ctx) => {
          const total = ctx.storage.map(accounts).reduceIncremental("custom", {
            initial: () => 0,
            project: (value) => value,
            add: (sum, value) => {
              if (value === 4) throw new Error("bad value")
              return sum + value
            },
            remove: (sum, value) => sum - value,
          })
          return ctx.computed("result", () => result(total.get()))
        })
      },
    ),
  )
  expect(
    settled(
      sdk.settle(coverage, () => sdk.raw.applyTransition([row(2, 4)])),
    ).outcomes.get("total"),
  ).toEqual(failed)
  expect(
    settled(
      sdk.settle(coverage, () => sdk.raw.applyTransition([row(2, 5)])),
    ).outcomes.get("total"),
  ).toEqual(result(7))
  sdk.dispose()
})
