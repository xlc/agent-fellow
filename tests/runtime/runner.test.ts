import { expect, test } from "bun:test"
import {
  assetHubGenesis,
  polkadotChains,
} from "../../src/chain/polkadot-genesis.ts"
import {
  ChainError,
  type PinnedBlock,
  type WatchPlan,
} from "../../src/chain/source.ts"
import {
  defineInvariant,
  type InvariantDefinition,
  type InvariantLevel,
  type LoadedInvariant,
  type RuntimeContext,
} from "../../src/invariants/definition.ts"
import { expect as invariantExpect } from "../../src/invariants/expect.ts"
import { InvariantRunner } from "../../src/invariants/runner.ts"
import { defineProfiledCheck, watchPlan } from "../../src/invariants/storage.ts"
import { StateStore } from "../../src/monitor/state-store.ts"
import { rawDependencies } from "../../src/reactive/computed.ts"
import { InvariantRegistry } from "../../src/runtime/registry.ts"
import type { JsonValue } from "../../src/types.ts"
import { genesis, otherGenesis } from "../fixtures/monitor-replay.ts"
import { accounts, change, codec, idKey, row } from "../reactive/fixture.ts"

const context: RuntimeContext = {
  genesis,
  installed: {
    blockHash: genesis,
    codeHash: genesis,
    metadataHash: genesis,
    specName: "test",
    specVersion: 1,
    metadata: new Uint8Array(),
  },
  execution: null,
}
const empty = { keys: [], mainTriePrefixes: [] }
const control = { childTrie: null, key: "0xff" } as const
function loaded(
  id: string,
  level: InvariantLevel,
  spec: Omit<InvariantDefinition, "level">,
): LoadedInvariant {
  return {
    definition: defineInvariant(level, spec),
    reference: { id, module: "/fixture", category: "general" },
  }
}

test("only Asset Hub can prepare child-trie watches", () => {
  const childKey = { childTrie: "0xab", key: "0xcc" } as const
  const childPrefix = { childTrie: "0xab", prefix: "0xaa" } as const
  const previous: WatchPlan = {
    keys: [control, childKey],
    mainTriePrefixes: ["0xbb"],
    childTriePrefixes: [childPrefix],
  }
  const registry = new InvariantRegistry([
    loaded("child-watch", "error", {
      revision: "1",

      declare: () => ({
        controls: watchPlan({ address: childKey, codec }),
        data: watchPlan(accounts, childPrefix),
        select: () => ({
          kind: "run",
          key: "child",
          build: (ctx) =>
            ctx.computed("result", () => invariantExpect(1).toEqual(1)),
        }),
      }),
    }),
  ])
  expect(
    registry.prepare({ ...context, genesis: assetHubGenesis }, empty).watch,
  ).toEqual({
    keys: [childKey],
    mainTriePrefixes: [accounts.prefix],
    childTriePrefixes: [childPrefix],
  })
  const otherChains = polkadotChains.filter(
    (genesis) => genesis !== assetHubGenesis,
  )
  for (const genesis of [...otherChains, otherGenesis] as const) {
    const prepared = registry.prepare({ ...context, genesis }, previous)
    expect(prepared.checks[0]?.plan).toEqual({
      kind: "unsupported",
      reason: "Child trie monitoring is disabled",
    })
    expect(prepared.watch).toEqual({
      keys: [control],
      mainTriePrefixes: ["0xbb"],
      childTriePrefixes: [],
    })
  }
})

test("scoped declarations retain their receiver and skip execution metadata on other chains", async () => {
  class ScopedInvariant {
    get reason() {
      return "scoped-fixture"
    }

    readonly revision = "1"
    readonly chains = [`0x${genesis.slice(2).toUpperCase()}`] as const
    readonly needsExecutionRuntime = true

    declare() {
      return { kind: "unsupported", reason: this.reason } as const
    }
  }

  const registry = new InvariantRegistry([
    loaded("scoped-fixture", "error", new ScopedInvariant()),
  ])
  expect(registry.prepare(context, empty).checks[0]?.plan).toEqual({
    kind: "unsupported",
    reason: "scoped-fixture",
  })
  const pin: PinnedBlock = {
    block: {
      hash: genesis,
      parentHash: otherGenesis,
      stateRoot: genesis,
      number: 1,
    },
    signal: new AbortController().signal,
    runtime: async () => context.installed,
    executionRuntime: async () => {
      throw new Error("Unneeded execution runtime fetch")
    },
    async *snapshot() {},
  }
  const prepared = await registry.prepareAt(otherGenesis, pin, empty)
  expect(prepared.checks[0]?.plan).toEqual({
    kind: "unsupported",
    reason: "Invariant does not support this chain",
  })
})

test("an execution-aware profile rebuilds when only the execution runtime changes", () => {
  const check: LoadedInvariant = {
    reference: {
      id: "execution-profile",
      module: "/fixture",
      category: "general",
    },
    definition: defineProfiledCheck(
      "error",
      { needsExecutionRuntime: true },
      ({ execution }) => ({
        data: empty,
        build: ({ computed }) =>
          computed("execution version", () =>
            invariantExpect(execution?.specVersion).toEqual(1),
          ),
      }),
    ),
  }
  const registry = new InvariantRegistry([check])
  const runner = new InvariantRunner(new StateStore(), registry)
  const sample = {
    blockNumber: 1,
    observedAt: 1,
    continuous: false,
    previous: new Map(),
  }
  const evaluate = (execution: RuntimeContext["execution"]) => {
    const prepared = registry.prepare({ ...context, execution }, empty)
    return runner.settle(
      prepared,
      { blockHash: context.installed.blockHash, covered: empty },
      [],
      sample,
    ).results[0]?.outcome
  }
  try {
    expect(evaluate(context.installed)).toEqual({
      kind: "evaluated",
      status: "ok",
    })
    expect(
      evaluate({
        ...context.installed,
        codeHash: otherGenesis,
        specVersion: 2,
      }),
    ).toMatchObject({ kind: "evaluated", status: "error" })
    expect(evaluate(context.installed)).toEqual({
      kind: "evaluated",
      status: "ok",
    })
  } finally {
    runner.dispose()
  }
})

test("selectors switch before decoding, retain stable branches, and isolate failures", () => {
  let builds = 0
  let contributions = 0
  const sum = loaded("sum", "error", {
    revision: "1",

    declare(runtime) {
      if (runtime.installed.specName !== "test")
        return { kind: "unsupported", reason: "Unknown descriptors" }
      return {
        controls: { keys: [control], mainTriePrefixes: [] },
        data: { keys: [], mainTriePrefixes: ["0xaa"] },
        select({ settings, storage }) {
          settings.get()
          const marker = storage.value({ address: control, codec }).get()
          if (marker === 2)
            return {
              kind: "deferred",
              migrationId: "m",
              reason: "Moving",
              observation: { phase: "moving" },
            }
          if (marker === 3) throw new Error("Unreadable marker")
          return {
            kind: "run",
            key: "stable",
            build(ctx) {
              builds++
              const total = ctx.storage.map(accounts).sum("total", (value) => {
                contributions++
                return BigInt(value)
              })
              return ctx.computed("outcome", () => {
                const value = total.get()
                return invariantExpect(value).toBeLessThan(100n, {
                  details: { total: String(value) },
                })
              })
            },
          }
        },
      }
    },
  })
  const independent = loaded("other", "warning", {
    revision: "1",

    declare: () => ({
      data: empty,
      controls: empty,
      select: () => ({
        kind: "run",
        key: "always",
        build: (ctx) =>
          ctx.computed("constant", () => invariantExpect(0).toEqual(0)),
      }),
    }),
  })
  const runner = new InvariantRunner(
    new StateStore(),
    new InvariantRegistry([sum, independent]),
  )
  let previous = runner.registry.prepare(context, empty).watch
  let observations = new Map<string, JsonValue>()
  function run(
    changes: Parameters<InvariantRunner["settle"]>[2],
    runtime = context,
  ) {
    const prepared = runner.registry.prepare(runtime, previous)
    const result = runner.settle(
      prepared,
      { blockHash: runtime.installed.blockHash, covered: prepared.watch },
      changes,
      {
        blockNumber: 1,
        observedAt: 100,
        continuous: true,
        previous: observations,
      },
    )
    expect(result.results[1]?.outcome).toMatchObject({ status: "ok" })
    previous = prepared.watch
    observations = result.observations
    return result
  }
  try {
    expect(run([row(1, 4), row(2, 6)]).results[0]?.outcome).toMatchObject({
      details: { total: "10" },
    })
    const selector = runner.selection("sum")
    if (!selector) throw new Error("Missing selection")
    expect(rawDependencies(selector, { nodes: 32, edges: 32 }).inputs).toEqual(
      expect.arrayContaining([
        { kind: "address", address: control },
        { kind: "runtime", name: "pinned runtime" },
        { kind: "configuration", name: "sum" },
      ]),
    )
    const upgraded: RuntimeContext = {
      ...context,
      installed: {
        ...context.installed,
        specVersion: 2,
        metadataHash: otherGenesis,
      },
    }
    expect(run([row(2, 7)], upgraded).results[0]?.outcome).toMatchObject({
      details: { total: "11" },
    })
    expect([builds, contributions]).toEqual([1, 3])
    const deferred = run([
      change(control.key, 2),
      { childTrie: null, key: idKey(2), value: Uint8Array.of(2, 2) },
    ])
    expect(deferred.results[0]?.outcome).toMatchObject({ kind: "deferred" })
    expect(deferred.observations).toEqual(
      new Map([["sum", { phase: "moving" }]]),
    )
    expect(contributions).toBe(3)
    expect(run([change(control.key, 3)]).results[0]?.outcome.kind).toBe(
      "execution-error",
    )
    const unknown = run([], {
      ...context,
      installed: { ...context.installed, specName: "other" },
    })
    expect(unknown.results[0]?.outcome.kind).toBe("unsupported")
    expect(unknown.observations).toEqual(deferred.observations)
    expect(previous.mainTriePrefixes).toEqual(["0xaa"])
    const stable = run([
      change(control.key, null),
      row(1, null),
      row(2, 20),
      row(3, 7),
    ])
    expect(stable.results[0]?.outcome).toMatchObject({
      details: { total: "27" },
    })
    expect(builds).toBe(2)
    expect(() =>
      runner.settle(
        runner.registry.prepare(context, empty),
        { blockHash: genesis, covered: empty },
        [row(2, 0)],
        {
          blockNumber: 2,
          observedAt: 101,
          continuous: true,
          previous: new Map(),
        },
      ),
    ).toThrowErrorMatchingSnapshot()
    expect(run([]).results[0]?.outcome).toMatchObject({
      details: { total: "27" },
    })
  } finally {
    runner.dispose()
  }
})

test("pinned preparation binds both descriptors to their blocks and tolerates a pruned parent", async () => {
  const runner = new InvariantRunner(
    new StateStore(),
    new InvariantRegistry([
      loaded("hooks", "error", {
        revision: "1",

        needsExecutionRuntime: true,
        declare: () => ({ kind: "unsupported", reason: "fixture" }),
      }),
    ]),
  )
  const parent = { ...context.installed, blockHash: otherGenesis } as const
  const pin: PinnedBlock = {
    block: {
      hash: genesis,
      parentHash: otherGenesis,
      stateRoot: genesis,
      number: 10,
    },
    signal: new AbortController().signal,
    runtime: async () => context.installed,
    executionRuntime: async () => parent,
    async *snapshot() {},
  }
  try {
    const exact = await runner.registry.prepareAt(genesis, pin, empty)
    expect(exact.runtime.execution).toBe(parent)
    const pruned = await runner.registry.prepareAt(
      genesis,
      {
        ...pin,
        executionRuntime: async () => {
          throw new ChainError("unavailable", "Historical state pruned")
        },
      },
      empty,
    )
    expect(pruned.runtime.execution).toBe(null)
    await expect(
      runner.registry.prepareAt(
        genesis,
        { ...pin, runtime: async () => parent },
        empty,
      ),
    ).rejects.toThrowErrorMatchingSnapshot()
    await expect(
      runner.registry.prepareAt(
        genesis,
        { ...pin, executionRuntime: async () => context.installed },
        empty,
      ),
    ).rejects.toThrowErrorMatchingSnapshot()
    await expect(
      runner.registry.prepareAt(
        genesis,
        {
          ...pin,
          executionRuntime: async () => {
            throw new ChainError("session-lost", "Disconnected")
          },
        },
        empty,
      ),
    ).rejects.toThrowErrorMatchingSnapshot()
  } finally {
    runner.dispose()
  }
})

test("an invalid migration observation stays local to its check", () => {
  const bad = loaded("broken", "error", {
    revision: "1",

    declare: () => ({
      controls: empty,
      data: empty,
      select: () => ({
        kind: "unsupported",
        reason: "broken",
        observation: BigInt(4) as unknown as JsonValue,
      }),
    }),
  })
  const good = loaded("good", "error", {
    revision: "1",

    declare: () => ({ kind: "unsupported", reason: "No profile" }),
  })
  const registry = new InvariantRegistry([bad, good])
  const runner = new InvariantRunner(new StateStore(), registry)
  try {
    const plan = registry.prepare(context, empty)
    const { results, observations } = runner.settle(
      plan,
      { blockHash: genesis, covered: plan.watch },
      [],
      {
        blockNumber: 1,
        observedAt: 100,
        continuous: false,
        previous: new Map<string, JsonValue>([
          ["broken", { height: 42 }],
          ["good", null],
          ["removed", 1],
        ]),
      },
    )
    expect(results.map((r) => r.outcome.kind)).toEqual([
      "execution-error",
      "unsupported",
    ])
    expect(observations).toEqual(
      new Map<string, JsonValue>([
        ["broken", { height: 42 }],
        ["good", null],
      ]),
    )
  } finally {
    runner.dispose()
  }
})
