import { expect, test } from "bun:test"
import { AccountId, Blake2256 } from "@polkadot-api/substrate-bindings"
import { getTypedCodecs } from "polkadot-api"
import { assetHub, relay } from "../../.papi/descriptors/dist/index.js"
import accountConsumerReferences from "../../checks/account-consumer-references.ts"
import assetSufficientAccounts from "../../checks/asset-sufficient-accounts.ts"
import disabledValidators from "../../checks/disabled-validators.ts"
import totalIssuance from "../../checks/total-issuance/index.ts"
import { StorageCodecs } from "../../src/chain/codecs.ts"
import { toHex } from "../../src/chain/rpc.ts"
import type { Hex, StorageChange, WatchPlan } from "../../src/chain/source.ts"
import { collectivesGenesis } from "../../src/governance/fellowship-referenda.ts"
import type { RuntimeContext } from "../../src/invariants/definition.ts"
import { InvariantRunner } from "../../src/invariants/runner.ts"
import { StateStore } from "../../src/monitor/state-store.ts"
import { assetHubGenesis } from "../../src/runtime/frame-migrations.ts"
import { relayGenesis } from "../../src/runtime/polkadot.ts"
import { InvariantRegistry } from "../../src/runtime/registry.ts"
import type { JsonValue } from "../../src/types.ts"

const definitions = [
  accountConsumerReferences,
  disabledValidators,
  assetSufficientAccounts,
]
async function fixture(genesis: Hex = assetHubGenesis) {
  const isAssetHub = genesis === assetHubGenesis
  const descriptor = isAssetHub ? assetHub : relay
  const metadata = await descriptor.getMetadata()
  const installed = {
    blockHash: genesis,
    metadata,
    metadataHash: toHex(Blake2256(metadata)),
    codeHash: genesis,
    specName: isAssetHub ? "statemint" : "polkadot",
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
      definitions.map((definition) => ({
        definition,
        reference: {
          id: definition.id,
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
    cursor: row(
      key("MultiBlockMigrations", "Cursor"),
      query.MultiBlockMigrations.Cursor.value.enc({
        type: "Stuck",
        value: undefined,
      }),
    ),
    account(
      id: number,
      refs: [providers: number, consumers: number, sufficients: number] | null,
    ) {
      const value =
        refs &&
        query.System.Account.value.enc({
          nonce: 0,
          providers: refs[0],
          consumers: refs[1],
          sufficients: refs[2],
          data: { free: 0n, reserved: 0n, frozen: 0n, flags: 0n },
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
      if (genesis === relayGenesis)
        expect(initial[2]).toMatchObject({ kind: "unsupported" })

      const scans = f.runner.sdk.counters.prefixScans
      const changed = f.run([
        f.account(1, [0, 1, 1]),
        f.account(3, [0, 1, 0]),
        f.disabled(2),
      ])
      expect(changed[0]).toMatchObject({
        status: "error",
        message: "2 System accounts have consumers without a provider",
      })
      expect(changed[1]).toMatchObject({
        condition: "disabled-index-out-of-range",
      })
      expect(f.runner.sdk.counters.prefixScans).toBe(scans)
      const repaired = f.run([
        f.account(1, [1, 1, 0]),
        f.account(3, null),
        f.disabled(1, 1),
      ])
      expect(repaired[0]).toMatchObject({ status: "ok" })
      expect(repaired[1]).toMatchObject({ condition: "disabled-index-order" })
      expect(f.run([f.disabled(1, 0)])[1]).toMatchObject({
        condition: "disabled-index-order",
      })
      expect(f.run([f.disabled(0, 1)])[1]).toMatchObject({ status: "ok" })
    } finally {
      f.runner.dispose()
    }
  },
)

test("the asset bound skips destruction and defers during a migration", async () => {
  const f = await fixture()
  try {
    const initial = f.run([f.ready, f.asset(1, 2, 3), f.asset(2, 0, 1, true)])
    expect(initial[2]).toMatchObject({
      status: "error",
      message:
        "1 trust-backed assets report more sufficient accounts than total accounts",
    })
    expect(f.run([f.asset(1, 3, 3)])[2]).toMatchObject({ status: "ok" })
    const upgraded: RuntimeContext = {
      ...f.runtime,
      installed: { ...f.runtime.installed, codeHash: relayGenesis },
    }
    expect(f.run([], upgraded).map((outcome) => outcome.kind)).toEqual(
      Array(3).fill("evaluated"),
    )
    expect(f.run([f.cursor], upgraded).map((outcome) => outcome.kind)).toEqual(
      Array(3).fill("deferred"),
    )
    expect(
      f
        .run([{ ...f.cursor, value: null }], upgraded)
        .map((outcome) => outcome.kind),
    ).toEqual(Array(3).fill("unsupported"))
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
        id: totalIssuance.id,
        module: "/fixture",
        category: "accounting",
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
          value: query.Balances.TotalIssuance.value.enc(10_000_000_000_000n),
        },
      ],
      { blockNumber: 1, observedAt: 1, previous: new Map(), continuous: false },
    )
    expect(result.results[0]?.outcome).toMatchObject({
      kind: "evaluated",
      status: "error",
      condition: "issuance-excess",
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
