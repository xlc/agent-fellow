import { describe, expect, test } from "bun:test"
import { StateStore } from "../../src/monitor/state-store.ts"
import {
  accounts,
  change,
  coverage,
  full,
  mount,
  result,
  row,
  settled,
  setup,
} from "./fixture.ts"

describe("raw state", () => {
  test("coalesces bytes and preserves owned empty values, trie identity, and undo", () => {
    const main = { childTrie: null, key: "0xaa00" } as const
    const child = { childTrie: "0x02", key: "0xaa00" } as const
    const input = Buffer.of(7)
    const store = new StateStore([
      { ...main, value: input },
      { ...child, value: new Uint8Array() },
    ])
    input[0] = 8
    store.get(main)?.fill(9)
    expect(store.get(main)).toEqual(Uint8Array.of(7))
    expect(store.get(child)).toEqual(new Uint8Array())
    expect(
      store.applyTransition([
        { ...main, value: null },
        { ...main, key: "0xAA00", value: Uint8Array.of(7) },
      ]),
    ).toEqual({ changes: [], undo: [] })
    const changes = store.applyTransition([
      { ...main, value: new Uint8Array() },
      { ...child, value: null },
    ])
    expect(changes.undo).toEqual([
      { ...main, value: Uint8Array.of(7) },
      { ...child, value: new Uint8Array() },
    ])
    changes.changes[0]?.value?.fill(2)
    expect(store.has(main)).toBe(true)
    expect(store.has(child)).toBe(false)
    store.applyTransition(changes.undo)
    expect(store.get(main)).toEqual(Uint8Array.of(7))
    expect(store.get(child)).toEqual(new Uint8Array())
  })

  test("routes additions and deletions to overlapping and empty prefixes within their trie", () => {
    const store = new StateStore()
    const notify: string[] = []
    const wide = store.watchPrefix(
      { childTrie: null, prefix: "0x" },
      (key, present) => notify.push(`wide ${key} ${present}`),
    )
    const narrow = store.watchPrefix(
      { childTrie: null, prefix: "0xaa" },
      (key, present) => notify.push(`narrow ${key} ${present}`),
    )
    const child = store.watchPrefix(
      { childTrie: "0x01", prefix: "0xaa" },
      (key, present) => notify.push(`child ${key} ${present}`),
    )
    const main = change("0xaa", 1)
    store.applyTransition([main, { ...main, childTrie: "0x01" }])
    expect([...wide.keys]).toEqual(["0xaa"])
    expect([...narrow.keys]).toEqual(["0xaa"])
    expect([...child.keys]).toEqual(["0xaa"])
    store.applyTransition([change("0xaa", 2), change("0xaa", null)])
    expect(notify).toEqual([
      "wide 0xaa true",
      "narrow 0xaa true",
      "child 0xaa true",
      "wide 0xaa false",
      "narrow 0xaa false",
    ])
    for (const item of [wide, narrow, child]) item.dispose()
    expect(store.prefixCount).toBe(0)
  })

  test("rejects the reserved child trie identity before changing any row", () => {
    const store = new StateStore([change("0xaa", 1)])
    expect(() =>
      store.applyTransition([
        change("0xaa", 7),
        { ...change("0xaa", 9), childTrie: "0x" },
      ]),
    ).toThrowErrorMatchingSnapshot()
    expect(store.get({ childTrie: null, key: "0xaa" })).toEqual(
      Uint8Array.of(1),
    )
  })
})

test("tracks absent point keys and preserves a present projection of undefined", () => {
  const sdk = setup()
  const initial = settled(
    sdk.settle(
      coverage,
      () => {},
      () => {
        mount(sdk, "key", (ctx) => {
          const map = ctx.storage
            .map(accounts)
            .map("undefined", () => undefined)
          return ctx.computed("lookup", () =>
            result(
              `${map.has(4)}:${map.get(4)}:${Array.from(map.entries()).length}`,
            ),
          )
        })
      },
    ),
  )
  expect(initial.outcomes.get("key")).toEqual(result("false:undefined:0"))
  expect(
    settled(
      sdk.settle(coverage, () => sdk.raw.applyTransition([row(4, 1)])),
    ).outcomes.get("key"),
  ).toEqual(result("true:undefined:1"))
  expect(
    settled(
      sdk.settle(coverage, () => sdk.raw.applyTransition([row(4, null)])),
    ).outcomes.get("key"),
  ).toEqual(result("false:undefined:0"))
  sdk.dispose()
})

test("raw map enumeration reuses the live prefix index across membership edits", () => {
  const sdk = setup([row(1, 2)])
  const initial = settled(
    sdk.settle(
      coverage,
      () => {},
      () => {
        mount(sdk, "entries", (ctx) => {
          const map = ctx.storage.map(accounts)
          return ctx.computed("entries", () =>
            result(JSON.stringify(Array.from(map.entries()))),
          )
        })
      },
    ),
  )
  expect(initial.outcomes.get("entries")).toEqual(result("[[1,2]]"))
  const updated = settled(
    sdk.settle(coverage, () =>
      sdk.raw.applyTransition([row(1, null), row(2, 3)]),
    ),
  )
  expect(updated.outcomes.get("entries")).toEqual(result("[[2,3]]"))
  expect(sdk.counters.prefixScans).toBe(1)
  sdk.dispose()
  expect(sdk.counters.activePrefixes).toBe(0)
})

test("changed rows update only their projections and contributions", () => {
  const rows = Array.from({ length: 1200 }, (_, index) => row(index, 2))
  const sdk = setup(rows)
  const rate = sdk.input("configuration", "rate", 1n)
  settled(
    sdk.settle(
      coverage,
      () => {},
      () => {
        mount(sdk, "sum", (ctx) => {
          const sum = ctx.storage
            .map(accounts)
            .sum("sum accounts", (value) => BigInt(value) * rate.get())
          return ctx.computed("sum result", () => result(sum.get()))
        })
      },
    ),
  )
  const before = sdk.counters
  const changed = settled(
    sdk.settle(coverage, () =>
      sdk.raw.applyTransition([row(4, 6), row(99, 9), row(411, 8)]),
    ),
  )
  expect(changed.outcomes.get("sum")).toEqual(result(2417n))
  expect(sdk.counters.projections - before.projections).toBe(3)
  expect(sdk.counters.decodes - before.decodes).toBe(3)
  expect(sdk.counters.aggregateUpdates - before.aggregateUpdates).toBe(1)
  expect(sdk.counters.prefixScans).toBe(before.prefixScans)
  const after = sdk.counters
  settled(
    sdk.settle(coverage, () =>
      sdk.raw.applyTransition([change("0xbb", 4), row(4, 6)]),
    ),
  )
  expect(sdk.counters).toEqual(after)
  const shared = settled(sdk.settle(coverage, () => rate.set(2n)))
  expect(shared.outcomes.get("sum")).toEqual(result(4834n))
  expect(sdk.counters.projections - after.projections).toBe(1200)
  expect(sdk.counters.decodes).toBe(after.decodes)
  sdk.dispose()
})

test("grouped sums update affected groups and replay the same totals after undo", () => {
  const sdk = setup([row(1, 3), row(2, 5), row(3, 3)])
  try {
    const initial = settled(
      sdk.settle(
        coverage,
        () => {},
        () =>
          mount(sdk, "groups", (ctx) => {
            const groups = ctx.storage.groupSums(
              "balances by bucket",
              accounts,
              (value, id) => [
                value > 3 ? "0x02" : "0x01",
                [BigInt(value), BigInt(id)],
              ],
            )
            return ctx.computed("totals", () =>
              result(
                [...groups.keys()]
                  .sort()
                  .map((group) => groups.get(group).join(","))
                  .join("/"),
              ),
            )
          }),
      ),
    )
    expect(initial.outcomes.get("groups")).toEqual(result("6,4/5,2"))
    const before = sdk.counters
    const changed = settled(
      sdk.settle(coverage, () => sdk.raw.applyTransition([row(3, 9)])),
    )
    expect(changed.outcomes.get("groups")).toEqual(result("3,1/14,5"))
    expect(sdk.counters.projections - before.projections).toBe(2)
    expect(sdk.counters.slots).toBe(0)
    expect(sdk.counters.aggregateUpdates - before.aggregateUpdates).toBe(2)
    const undone = settled(
      sdk.settle(coverage, () => sdk.raw.applyTransition(changed.value.undo)),
    )
    expect(undone.outcomes.get("groups")).toEqual(
      initial.outcomes.get("groups"),
    )
    expect(sdk.counters.prefixScans).toBe(before.prefixScans)

    const corrupt = { ...row(2, 5), value: new Uint8Array() }
    const bad = settled(
      sdk.settle(coverage, () => sdk.raw.applyTransition([corrupt])),
    )
    expect(bad.outcomes.get("groups")?.kind).toBe("execution-error")
    const removed = settled(
      sdk.settle(coverage, () => sdk.raw.applyTransition([row(2, null)])),
    )
    expect(removed.outcomes.get("groups")).toEqual(result("6,4"))
  } finally {
    sdk.dispose()
  }
})

test("rejects undeclared reads and treats missing coverage as a failed transition", () => {
  const sdk = setup()
  const watch = { keys: [], mainTriePrefixes: ["0xaa"] } as const
  const accepted = sdk.settle(
    coverage,
    () => {},
    () => {
      const ctx = sdk.branch(watch)
      expect(() =>
        ctx.storage.map({ ...accounts, prefix: "0x" }),
      ).toThrowErrorMatchingSnapshot()
      expect(() =>
        ctx.storage.value({
          address: change("0xbb", 0),
          codec: accounts.codec,
        }),
      ).toThrowErrorMatchingSnapshot()
    },
  )
  expect(accepted.kind).toBe("settled")
  expect(
    sdk.settle(
      { ...coverage, covered: { ...full, mainTriePrefixes: [] } },
      () => {},
    ).kind,
  ).toBe("shared-failure")
  expect(sdk.counters.queuedJobs).toBe(0)
})

test("a value-only sum handles raw changes, bad bytes and rollback without retaining per-account slots", () => {
  const sdk = setup([row(1, 7), row(2, 9)])
  try {
    const start = settled(
      sdk.settle(
        coverage,
        () => {},
        () => {
          mount(sdk, "sum", (ctx) => {
            const sum = ctx.storage.sumValues("bytes", accounts, (bytes) => {
              const n = bytes[0]
              bytes.fill(0)
              if (n === 255 || n === undefined) throw new Error("bad balance")
              return BigInt(n)
            })
            return ctx.computed("balance", () => result(sum.get()))
          })
        },
      ),
    )
    expect(start.outcomes.get("sum")).toEqual(result(16))
    expect(sdk.counters).toMatchObject({ slots: 0, decodes: 2, prefixScans: 1 })
    const changed = settled(
      sdk.settle(coverage, () =>
        sdk.raw.applyTransition([
          row(1, 255),
          row(2, null),
          row(3, 20),
          { ...row(1, 80), childTrie: "0x04" },
          change("0xbb", 3),
        ]),
      ),
    )
    expect(changed.outcomes.get("sum")?.kind).toBe("execution-error")
    expect(sdk.counters).toMatchObject({ slots: 0, decodes: 6, prefixScans: 1 })
    expect(sdk.raw.get(row(3, 0))).toEqual(Uint8Array.of(20))
    const restored = settled(
      sdk.settle(coverage, () => sdk.raw.applyTransition(changed.value.undo)),
    )
    expect(restored.outcomes.get("sum")).toEqual(result(16))
    expect(sdk.raw.get(row(1, 0))).toEqual(Uint8Array.of(7))
    expect(sdk.counters).toMatchObject({
      slots: 0,
      decodes: 10,
      prefixScans: 1,
    })
  } finally {
    sdk.dispose()
  }
})
