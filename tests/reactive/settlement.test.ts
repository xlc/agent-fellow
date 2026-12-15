import { expect, test } from "bun:test"
import { runInAction } from "mobx"
import type { Value } from "../../src/reactive/computed.ts"
import {
  accounts,
  change,
  codec,
  coverage,
  full,
  mount,
  result,
  row,
  settled,
  setup,
} from "./fixture.ts"

test("never stages an old result when an enclosing action prevents settlement", () => {
  const sdk = setup([row(1, 1)])
  settled(
    sdk.settle(
      coverage,
      () => {},
      () => {
        mount(sdk, "sum", (ctx) => {
          const sum = ctx.storage.map(accounts).sum("sum", BigInt)
          return ctx.computed("sum outcome", () => result(sum.get()))
        })
      },
    ),
  )
  const nested = runInAction(() =>
    sdk.settle({ ...coverage, blockHash: "0x02" }, () =>
      sdk.raw.applyTransition([row(1, 2)]),
    ),
  )
  expect(nested).toMatchObject({
    kind: "shared-failure",
    error: { kind: "transition" },
  })
  expect(sdk.counters.queuedJobs).toBe(0)
})

test("rejects a second raw batch whose undo would start at an intermediate state", () => {
  const sdk = setup([row(1, 1)])
  const attempt = sdk.settle(coverage, () => {
    const first = sdk.raw.applyTransition([row(1, 2)])
    expect(() => sdk.raw.applyTransition([row(1, 3)])).toThrow()
    return first
  })
  expect(attempt).toMatchObject({
    kind: "shared-failure",
    error: { kind: "transition" },
  })
})

test("rejects an old control view whose declaration is uncovered at the target", () => {
  const sdk = setup([change("0xbb", 7)])
  const watch = { keys: [change("0xbb", 0)], mainTriePrefixes: [] }
  let read: (() => number | undefined) | undefined
  let dispose: (() => void) | undefined
  settled(
    sdk.settle(
      coverage,
      () => {},
      () => {
        const control = sdk.control(watch)
        const selector = control.computed("selector", () =>
          control.storage.value({ address: change("0xbb", 0), codec }).get(),
        )
        read = () => selector.get()
        dispose = control.dispose
        expect(read()).toBe(7)
      },
    ),
  )
  const actual = sdk.settle(
    { ...coverage, covered: { keys: [], mainTriePrefixes: ["0xaa"] } },
    () => {},
    () => {
      try {
        read?.()
      } catch {
        /* The runner can catch a failed selector. */
      }
      dispose?.()
    },
  )
  expect(actual).toMatchObject({
    kind: "shared-failure",
    error: { kind: "transition" },
  })
})

test("isolates invalid check outcomes from valid results before durable staging", () => {
  const sdk = setup()
  const actual = settled(
    sdk.settle(
      coverage,
      () => {},
      () => {
        mount(sdk, "malformed", () => ({
          get: () => ({
            kind: "evaluated",
            status: "ok",
            message: "invalid",
            details: Number.NaN,
          }),
        }))
        mount(sdk, "valid", () => ({ get: () => result(1) }))
      },
    ),
  )
  expect(actual.outcomes.get("malformed")?.kind).toBe("execution-error")
  expect(actual.outcomes.get("valid")).toEqual(result(1))
  sdk.dispose()
})

test("staged outcomes do not expose the cached computation to mutation", () => {
  const sdk = setup()
  let evaluations = 0
  const actual = settled(
    sdk.settle(
      coverage,
      () => {},
      () => {
        mount(sdk, "check", () => ({
          get: () => {
            evaluations++
            return {
              kind: "evaluated",
              status: "ok",
              message: "original",
              details: { balance: 7 },
            }
          },
        }))
      },
    ),
  )
  const exported = actual.outcomes.get("check")
  if (
    exported?.kind !== "evaluated" ||
    typeof exported.details !== "object" ||
    exported.details === null ||
    Array.isArray(exported.details)
  ) {
    throw new Error("Missing fixture outcome")
  }
  exported.message = "edited"
  exported.details.balance = 99
  expect(
    settled(sdk.settle(coverage, () => {})).outcomes.get("check"),
  ).toMatchObject({
    message: "original",
    details: { balance: 7 },
  })
  expect(evaluations).toBe(1)
  sdk.dispose()
})

test("initialization and debit, credit, issuance changes expose one consistent root computation", () => {
  const sdk = setup([row(1, 9), row(2, 3), change("0xbb", 12)])
  const height = sdk.input("block", "number", 1)
  const evaluations: string[] = []
  const heights: number[] = []
  const first = settled(
    sdk.settle(
      coverage,
      () => {},
      () => {
        mount(sdk, "issuance", (ctx) => {
          const issuance = ctx.storage.value({
            address: change("0xbb", 0),
            codec,
            whenMissing: () => 0,
          })
          const total = ctx.storage
            .map(accounts)
            .map("identity", (value) => value)
            .filter("positive", (value) => value > 0)
            .sum("balances", BigInt)
          const difference = ctx.computed("difference", () => {
            const balances = total.get()
            evaluations.push(`${issuance.get()}:${balances}`)
            return BigInt(issuance.get()) - balances
          })
          return ctx.computed("outcome", () => result(difference.get()))
        })
        mount(sdk, "height", (ctx) =>
          ctx.computed("height", () => {
            heights.push(height.get())
            return result(height.get())
          }),
        )
        expect(evaluations).toEqual([])
      },
    ),
  )
  expect(first.outcomes.get("issuance")).toEqual(result(0n))
  const second = settled(
    sdk.settle({ ...coverage, blockHash: "0x02" }, () => {
      height.set(2)
      sdk.raw.applyTransition([row(1, 5), row(2, 10), change("0xbb", 15)])
    }),
  )
  expect(second.blockHash).toBe("0x02")
  expect(second.outcomes.get("issuance")).toEqual(result(0n))
  const quiet = settled(
    sdk.settle({ ...coverage, blockHash: "0x03" }, () => height.set(3)),
  )
  expect(quiet.outcomes.get("issuance")).toEqual(
    second.outcomes.get("issuance"),
  )
  expect(evaluations).toEqual(["12:12", "15:15"])
  expect(heights).toEqual([1, 2, 3])
  sdk.dispose()
})

test("guards obsolete decoders across runtime replacement and undo", () => {
  const sdk = setup([row(1, 7), change("0xbb", 0)])
  const decodes: string[] = []
  const latest = { ...row(1, null), value: Uint8Array.of(0xff, 13) }
  let disposeBranch: (() => void) | undefined
  let selected: number | undefined
  const select = () => {
    const control = sdk.control({
      keys: [change("0xbb", 0)],
      mainTriePrefixes: [],
    })
    const version = control.storage
      .value({ address: change("0xbb", 0), codec })
      .get()
    control.dispose()
    if (version === selected) return
    disposeBranch?.()
    selected = version
    const ctx = mount(sdk, "sum", (ctx) => {
      const map = ctx.storage.map({
        ...accounts,
        codec: {
          identity: `layout ${version}`,
          decode(raw) {
            decodes.push(`${version}:${raw.length}`)
            if (version === 1) {
              if (raw[0] !== 0xff || raw.length !== 2)
                throw new Error("Current layout expected")
              return raw[1] ?? 0
            }
            return codec.decode(raw)
          },
        },
      })
      const sum = map.sum("balances", BigInt)
      return ctx.computed("sum", () => result(sum.get()))
    })
    disposeBranch = ctx.dispose
  }
  expect(
    settled(sdk.settle(coverage, () => {}, select)).outcomes.get("sum"),
  ).toEqual(result(7n))
  const upgraded = settled(
    sdk.settle(
      coverage,
      () => sdk.raw.applyTransition([latest, change("0xbb", 1)]),
      select,
    ),
  )
  expect(upgraded.outcomes.get("sum")).toEqual(result(13n))
  const replacement = settled(
    sdk.settle(
      coverage,
      () => sdk.raw.applyTransition(upgraded.value.undo),
      select,
    ),
  )
  expect(replacement.outcomes.get("sum")).toEqual(result(7n))
  const clean = setup([row(1, 7), change("0xbb", 0)])
  const rebuilt = settled(
    clean.settle(
      coverage,
      () => {},
      () => {
        mount(clean, "sum", (ctx) => {
          const total = ctx.storage.map(accounts).sum("balances", BigInt)
          return ctx.computed("sum", () => result(total.get()))
        })
      },
    ),
  )
  expect(replacement.outcomes).toEqual(rebuilt.outcomes)
  expect(decodes).toEqual(["0:1", "1:2", "0:1"])
  clean.dispose()
  sdk.dispose()
})

test("aborts a failed preflight before readers can use partially installed state", () => {
  const sdk = setup([row(1, 6)])
  let runs = 0
  const build = () =>
    mount(sdk, "state", (ctx) => {
      const total = ctx.storage.map(accounts).sum("total", (value) => {
        runs++
        return BigInt(value)
      })
      return ctx.computed("state", () => result(total.get()))
    })
  const baseline = settled(sdk.settle(coverage, () => {}, build))
  expect(baseline.outcomes.get("state")).toEqual(result(6n))
  const failed = sdk.settle(
    coverage,
    () => sdk.raw.applyTransition([row(1, 9)]),
    () => {
      throw new Error("coverage changed")
    },
  )
  expect(failed).toMatchObject({
    kind: "shared-failure",
    error: { kind: "transition" },
  })
  expect(runs).toBe(1)
  expect(sdk.counters.slots).toBe(0)
  expect(sdk.counters.queuedJobs).toBe(0)
  const restored = setup([row(1, 6)])
  const recovery = settled(
    restored.settle(
      coverage,
      () => restored.raw.applyTransition([row(2, 3)]),
      () => {
        mount(restored, "state", (ctx) => {
          const total = ctx.storage.map(accounts).sum("total", BigInt)
          return ctx.computed("state", () => result(total.get()))
        })
      },
    ),
  )
  expect(recovery.outcomes.get("state")).toEqual(result(9n))
  restored.dispose()
})

for (const oscillates of [false, true]) {
  test(
    oscillates
      ? "fails nonconverging collection work"
      : "rejects a stable feedback cycle",
    () => {
      const sdk = setup([row(1, 1)])
      const actual = sdk.settle(
        coverage,
        () => {},
        () => {
          mount(sdk, "healthy", (ctx) => {
            const total = ctx.storage.map(accounts).sum("total", BigInt)
            return ctx.computed("sum", () => result(total.get()))
          })
          const ctx = sdk.branch(full)
          let total: Value<bigint> | undefined
          const feedback = ctx.computed("feedback", () => total?.get())
          total = ctx.storage.map(accounts).sum("cycle", () => {
            try {
              const last = feedback.get()
              return oscillates && last === 1n ? 0n : 1n
            } catch {
              return 1n
            }
          })
          sdk.observeResult(
            ctx.scope,
            "cycle",
            ctx.computed("result", () => result(total?.get() ?? 0n)),
          )
        },
      )
      const { outcomes } = settled(actual)
      expect(outcomes.get("cycle")).toEqual({
        kind: "execution-error",
        message: oscillates
          ? "Reactive settlement failed (nonconverging)"
          : "Reactive settlement failed (cycle)",
      })
      expect(outcomes.get("healthy")).toEqual(result(1n))
      expect(sdk.counters.queuedJobs).toBe(0)
      expect(sdk.counters.slots).toBe(1)
      const next = settled(
        sdk.settle(coverage, () => sdk.raw.applyTransition([row(1, 5)])),
      )
      expect([...next.outcomes]).toEqual([["healthy", result(5n)]])
      sdk.dispose()
      expect(sdk.counters.slots).toBe(0)
    },
  )
}
