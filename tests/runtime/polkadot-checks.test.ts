import { expect, test } from "bun:test"
import { AccountId, Blake2256 } from "@polkadot-api/substrate-bindings"
import { getTypedCodecs } from "polkadot-api"
import {
  assetHub,
  collectives,
  coretime,
  people,
  relay,
} from "../../.papi/descriptors/dist/index.js"
import { assetSufficientAccounts } from "../../checks/asset-hub/asset-sufficient-accounts.ts"
import {
  disabledValidatorBounds,
  disabledValidatorOrder,
} from "../../checks/shared/disabled-validators.ts"
import {
  accountConsumerReferences,
  accountExistenceReferences,
} from "../../checks/shared/system.ts"
import { totalIssuance } from "../../checks/shared/total-issuance.ts"
import { StorageCodecs } from "../../src/chain/codecs.ts"
import {
  assetHubGenesis,
  collectivesGenesis,
  coretimeGenesis,
  peopleGenesis,
  relayGenesis,
} from "../../src/chain/polkadot-genesis.ts"
import { toHex } from "../../src/chain/rpc.ts"
import type { Hex, StorageChange, WatchPlan } from "../../src/chain/source.ts"
import {
  type InvariantGroup,
  invariantId,
  type RuntimeContext,
} from "../../src/invariants/definition.ts"
import { InvariantRunner } from "../../src/invariants/runner.ts"
import { StateStore } from "../../src/monitor/state-store.ts"
import { InvariantRegistry } from "../../src/runtime/registry.ts"
import type { JsonValue } from "../../src/types.ts"

const definitions = {
  accountConsumerReferences,
  disabledValidatorBounds,
  disabledValidatorOrder,
  assetSufficientAccounts,
}

type FixtureAccount = [
  providers: number,
  consumers: number,
  sufficients: number,
  state?: { nonce?: number; free?: bigint; reserved?: bigint; frozen?: bigint },
]

const runtimes = [
  { genesis: assetHubGenesis, descriptor: assetHub, specName: "statemint" },
  { genesis: relayGenesis, descriptor: relay, specName: "polkadot" },
  {
    genesis: coretimeGenesis,
    descriptor: coretime,
    specName: "coretime-polkadot",
  },
  { genesis: peopleGenesis, descriptor: people, specName: "people-polkadot" },
  {
    genesis: collectivesGenesis,
    descriptor: collectives,
    specName: "collectives",
  },
] as const

async function fixture(
  genesis: Hex = assetHubGenesis,
  checks: InvariantGroup = definitions,
) {
  const profile = runtimes.find((runtime) => runtime.genesis === genesis)
  if (!profile) throw new Error("Missing runtime fixture")
  const { descriptor, specName } = profile
  const metadata = await descriptor.getMetadata()
  const installed = {
    blockHash: genesis,
    metadata,
    metadataHash: toHex(Blake2256(metadata)),
    codeHash: genesis,
    specName,
    specVersion: 2007000,
  } as const
  const { query } = await getTypedCodecs(assetHub)
  const codecs = new StorageCodecs()
  const key = (pallet: string, entry: string, ...args: unknown[]) =>
    codecs.get(installed, pallet, entry).key(...args)
  const row = (key: Hex, value: Uint8Array | null): StorageChange => ({
    childTrie: null,
    key,
    value,
  })
  const address = (id: number) => AccountId(0).dec(new Uint8Array(32).fill(id))
  const runner = new InvariantRunner(
    new StateStore(),
    new InvariantRegistry(
      Object.entries(checks).map(([name, definition]) => ({
        definition,
        reference: {
          id: invariantId(name),
          module: "/fixture",
          category: "general",
        },
      })),
    ),
  )
  const runtime = { genesis, installed, execution: null }
  let watch: WatchPlan = { keys: [], mainTriePrefixes: [] }
  let previous = new Map<string, JsonValue>()
  let height = 0
  return {
    runner,
    runtime,
    ready: row(
      key("System", "LastRuntimeUpgrade"),
      query.System.LastRuntimeUpgrade.value.enc({
        spec_name: installed.specName,
        spec_version: installed.specVersion,
      }),
    ),
    cursor() {
      return row(
        key("MultiBlockMigrations", "Cursor"),
        query.MultiBlockMigrations.Cursor.value.enc({
          type: "Stuck",
          value: undefined,
        }),
      )
    },
    account(id: number, refs: FixtureAccount | null) {
      const value =
        refs &&
        query.System.Account.value.enc({
          nonce: refs[3]?.nonce ?? 0,
          providers: refs[0],
          consumers: refs[1],
          sufficients: refs[2],
          data: {
            free: refs[3]?.free ?? 0n,
            reserved: refs[3]?.reserved ?? 0n,
            frozen: refs[3]?.frozen ?? 0n,
            flags: 0n,
          },
        })
      return row(key("System", "Account", address(id)), value)
    },
    validators: row(
      key("Session", "Validators"),
      query.Session.Validators.value.enc([address(1), address(2)]),
    ),
    disabled(...indices: number[]) {
      const values = indices.map((index): [number, number] => [index, 0])
      return row(
        key("Session", "DisabledValidators"),
        query.Session.DisabledValidators.value.enc(values),
      )
    },
    asset(
      id: number,
      accounts: number,
      sufficients: number,
      destroying = false,
    ) {
      const owner = address(id)
      return row(
        key("Assets", "Asset", id),
        query.Assets.Asset.value.enc({
          owner,
          issuer: owner,
          admin: owner,
          freezer: owner,
          supply: BigInt(accounts),
          deposit: 0n,
          min_balance: 1n,
          is_sufficient: true,
          accounts,
          sufficients,
          approvals: 0,
          status: {
            type: destroying ? "Destroying" : "Live",
            value: undefined,
          },
        }),
      )
    },
    run(rows: StorageChange[], target: RuntimeContext = runtime) {
      height++
      const blockHash = `0x${height.toString(16).padStart(64, "0")}` as const
      const prepared = runner.registry.prepare(
        {
          ...target,
          installed: { ...target.installed, blockHash },
        },
        watch,
      )
      watch = prepared.watch
      const results = runner.settle(
        prepared,
        { blockHash, covered: watch },
        rows,
        {
          blockNumber: height,
          observedAt: height,
          continuous: height > 1,
          previous,
        },
      )
      previous = new Map(
        results.observations.map(({ id, observation }) => [
          id,
          observation.state,
        ]),
      )
      return results.results.map(({ outcome }) => outcome)
    },
  }
}

test("compatible chains can run account checks alongside genesis-scoped checks", async () => {
  const f = await fixture(assetHubGenesis, {
    accountExistenceReferences,
    accountConsumerReferences,
    disabledValidatorBounds,
    disabledValidatorOrder,
    assetSufficientAccounts,
    totalIssuance,
  })
  try {
    const outcomes = f.run([f.ready], {
      ...f.runtime,
      genesis: toHex(new Uint8Array(32)),
    })
    expect(outcomes.map(({ kind }) => kind)).toEqual([
      "evaluated",
      "evaluated",
      "unsupported",
      "unsupported",
      "unsupported",
      "unsupported",
    ])
  } finally {
    f.runner.dispose()
  }
})

test.each(runtimes.map(({ genesis }) => genesis))(
  "both account reference checks match a full state calculation on %s",
  async (genesis) => {
    const f = await fixture(genesis, {
      accountExistenceReferences,
      accountConsumerReferences,
    })
    const accounts = new Map<number, FixtureAccount>()

    function compare(updates: [number, FixtureAccount | null][]) {
      for (const [id, refs] of updates) {
        if (refs) accounts.set(id, refs)
        else accounts.delete(id)
      }
      const all = [...accounts.values()]
      const funded = all.filter(([, , , state]) =>
        [state?.free ?? 0n, state?.reserved ?? 0n, state?.frozen ?? 0n].some(
          Boolean,
        ),
      )
      const existing = funded.filter(
        ([providers, , sufficients]) => providers + sufficients > 0,
      )
      const validConsumers = all.filter(
        ([providers, consumers]) => providers > 0 || consumers === 0,
      )
      const unreferenced = funded.length - existing.length
      const orphaned = all.length - validConsumers.length
      expect(
        f.run([f.ready, ...updates.map(([id, refs]) => f.account(id, refs))]),
      ).toEqual([
        unreferenced === 0
          ? { kind: "evaluated", status: "ok" }
          : {
              kind: "evaluated",
              status: "warning",
              message: `Expected 0n, received ${unreferenced}n`,
            },
        orphaned === 0
          ? { kind: "evaluated", status: "ok" }
          : {
              kind: "evaluated",
              status: "error",
              message: `Expected 0n, received ${orphaned}n`,
            },
      ])
    }

    try {
      compare([
        [1, [1, 0, 0, { free: 1n }]],
        [2, [0, 0, 1, { free: 1n }]],
        [3, [0, 0, 0, { nonce: 7 }]],
        [4, [0, 0, 0]],
      ])
      const scans = f.runner.sdk.counters.prefixScans
      compare([
        [2, [0, 1, 1, { free: 1n }]],
        [3, [0, 0, 0, { nonce: 7, free: 1n }]],
        [5, [0, 0, 0, { reserved: 1n }]],
        [6, [0, 0, 0, { frozen: 1n }]],
      ])
      compare([
        [1, [0, 1, 0]],
        [3, [0, 0, 0, { nonce: 8 }]],
        [5, null],
        [6, [0, 0, 1, { frozen: 1n }]],
      ])
      compare([
        [1, null],
        [2, [1, 1, 0]],
      ])
      expect(f.runner.sdk.counters.prefixScans).toBe(scans)
    } finally {
      f.runner.dispose()
    }
  },
)

test.each([assetHubGenesis, relayGenesis] as const)(
  "shared checks evaluate, update, and clear findings on %s",
  async (genesis) => {
    const f = await fixture(genesis)
    try {
      const initial = f.run([
        f.ready,
        f.validators,
        f.disabled(0),
        f.account(1, [0, 0, 1]),
        f.account(2, [0, 0, 0]),
      ])
      expect(initial[0]).toEqual({ kind: "evaluated", status: "ok" })
      expect(initial[1]).toEqual({ kind: "evaluated", status: "ok" })
      expect(initial[2]).toEqual({ kind: "evaluated", status: "ok" })
      if (genesis === relayGenesis)
        expect(initial[3]).toMatchObject({ kind: "unsupported" })

      const scans = f.runner.sdk.counters.prefixScans
      const changed = f.run([
        f.account(1, [0, 1, 1]),
        f.account(3, [0, 1, 0]),
        f.disabled(2),
      ])
      expect(changed.slice(0, 3)).toMatchSnapshot(
        "consumer and bounds failures",
      )
      expect(f.runner.sdk.counters.prefixScans).toBe(scans)
      const repaired = f.run([
        f.account(1, [1, 1, 0]),
        f.account(3, null),
        f.disabled(1, 1),
      ])
      expect(repaired[0]).toMatchObject({ status: "ok" })
      expect(repaired[1]).toMatchObject({ status: "ok" })
      expect(repaired[2]).toMatchObject({ status: "error" })
      expect(f.run([f.disabled(2, 0)])[1]).toMatchObject({ status: "error" })
      expect(f.run([])[2]).toMatchSnapshot("out-of-order validators")
      expect(f.run([f.disabled(0, 1)]).slice(1, 3)).toEqual([
        { kind: "evaluated", status: "ok" },
        { kind: "evaluated", status: "ok" },
      ])
    } finally {
      f.runner.dispose()
    }
  },
)

test("the asset bound skips destruction and defers during a migration", async () => {
  const f = await fixture()
  try {
    const initial = f.run([f.ready, f.asset(1, 2, 3), f.asset(2, 0, 1, true)])
    expect(initial[3]).toMatchSnapshot("asset counters exceed the bound")
    expect(f.run([f.asset(1, 3, 3)])[3]).toMatchObject({ status: "ok" })
    const upgraded: RuntimeContext = {
      ...f.runtime,
      installed: { ...f.runtime.installed, codeHash: relayGenesis },
    }
    expect(f.run([], upgraded).map((outcome) => outcome.kind)).toEqual(
      Array(4).fill("evaluated"),
    )
    const cursor = f.cursor()
    expect(f.run([cursor], upgraded).map((outcome) => outcome.kind)).toEqual(
      Array(4).fill("deferred"),
    )
    expect(
      f
        .run([{ ...cursor, value: null }], upgraded)
        .map((outcome) => outcome.kind),
    ).toEqual(Array(4).fill("unsupported"))
  } finally {
    f.runner.dispose()
  }
})

test("issuance evaluates on Collectives using the upgrade marker without a migration cursor", async () => {
  // Issuance dependencies and their SCALE types from finalized Collectives block 10,307,885.
  const metadata = await Bun.file(
    new URL("../fixtures/runtime/collectives-issuance.scale", import.meta.url),
  ).bytes()
  const installed = {
    blockHash: collectivesGenesis,
    metadata,
    metadataHash: toHex(Blake2256(metadata)),
    codeHash:
      "0x94c5f0bab639b97b5b06a59bab8402309634a1d9a033f78fe29ad2c3cdaa0332",
    specName: "collectives",
    specVersion: 2007000,
  } as const
  const runtime: RuntimeContext = {
    genesis: collectivesGenesis,
    installed,
    execution: null,
  }
  const { query } = await getTypedCodecs(assetHub)
  const codecs = new StorageCodecs()
  const upgrade = codecs.get(installed, "System", "LastRuntimeUpgrade").key()
  const issuance = codecs.get(installed, "Balances", "TotalIssuance").key()
  const registry = new InvariantRegistry([
    {
      definition: totalIssuance,
      reference: {
        id: "total-issuance",
        module: "/fixture",
        category: "accounting",
        settings: { toleranceDot: "0.4" },
      },
    },
  ])
  const runner = new InvariantRunner(new StateStore(), registry)
  try {
    const plan = registry.prepare(runtime, { keys: [], mainTriePrefixes: [] })
    expect(plan.watch.keys.map(({ key }) => key).sort()).toEqual(
      [upgrade, issuance].sort(),
    )
    const result = runner.settle(
      plan,
      { blockHash: installed.blockHash, covered: plan.watch },
      [
        {
          childTrie: null,
          key: upgrade,
          value: query.System.LastRuntimeUpgrade.value.enc({
            spec_name: installed.specName,
            spec_version: installed.specVersion,
          }),
        },
        {
          childTrie: null,
          key: issuance,
          value: query.Balances.TotalIssuance.value.enc(4_000_000_001n),
        },
      ],
      { blockNumber: 1, observedAt: 1, previous: new Map(), continuous: false },
    )
    expect(result.results[0]?.outcome).toMatchObject({
      kind: "evaluated",
      status: "error",
      details: {
        signedDifferencePlancks: "4000000001",
        tolerancePlancks: "4000000000",
      },
    })

    const metadataWithCursor = await assetHub.getMetadata()
    const upgraded: RuntimeContext["installed"] = {
      ...installed,
      metadata: metadataWithCursor,
      metadataHash: toHex(Blake2256(metadataWithCursor)),
      codeHash: assetHubGenesis,
      specVersion: 2007001,
    }
    const cursor = codecs.get(upgraded, "MultiBlockMigrations", "Cursor").key()
    const next = registry.prepare(
      { ...runtime, installed: upgraded },
      plan.watch,
    )
    expect(next.watch.keys.map(({ key }) => key).sort()).toEqual(
      [upgrade, issuance, cursor].sort(),
    )
  } finally {
    runner.dispose()
  }
})
