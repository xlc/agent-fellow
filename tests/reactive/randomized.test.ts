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

test("incremental chains match independent full calculation after seeded transitions", () => {
  const sdk = setup()
  const state = new Map<number, number>()
  const threshold = sdk.input("configuration", "threshold", 5)
  const rate = sdk.input("configuration", "rate", 1)
  let seed = 0x8bfcb3
  const random = (range: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return Math.floor((seed / 0x100000000) * range)
  }
  settled(
    sdk.settle(
      coverage,
      () => {},
      () => {
        mount(sdk, "chain", (ctx) => {
          const source = ctx.storage.map(accounts)
          const derived = source
            .map("multiply", (value) => value * rate.get())
            .filter("threshold", (value, key) => value + key >= threshold.get())
            .map("plus key", (value, key) => value + key)
          const sum = derived.sum("sum", (value) => BigInt(value))
          const count = derived.count("count")
          const evens = derived.count("evens", (value) => value % 2 === 0)
          const moments = derived.reduceIncremental("second moment", {
            initial: () => 0n,
            project: (value) => BigInt(value) ** 2n,
            add: (total, value) => total + value,
            remove: (total, value) => total - value,
          })
          return ctx.computed("calculate result", () =>
            result(
              `${sum.get()}:${count.get()}:${evens.get()}:${moments.get()}:${source.get(7)}`,
            ),
          )
        })
      },
    ),
  )
  for (let index = 0; index < 150; index++) {
    const edits = Array.from({ length: random(12) }, () => {
      const key = random(24)
      const value = random(20)
      if (value < 5) {
        state.delete(key)
        return row(key, null)
      }
      state.set(key, value)
      return row(key, value)
    })
    if (index % 20 === 0) {
      for (const key of state.keys()) edits.push(row(key, null))
      state.clear()
    }
    const nextThreshold = random(40)
    const nextRate = random(4)
    const actual = settled(
      sdk.settle(coverage, () => {
        threshold.set(nextThreshold)
        rate.set(nextRate)
        return sdk.raw.applyTransition(edits)
      }),
    )
    let sum = 0n
    let count = 0
    let evens = 0
    let moment = 0n
    for (const [key, value] of state) {
      const projected = value * nextRate + key
      if (projected < nextThreshold) continue
      sum += BigInt(projected)
      count++
      if (projected % 2 === 0) evens++
      moment += BigInt(projected) ** 2n
    }
    expect(actual.outcomes.get("chain")).toEqual(
      result(`${sum}:${count}:${evens}:${moment}:${state.get(7)}`),
    )
  }
  sdk.dispose()
})
