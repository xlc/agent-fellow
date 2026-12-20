import { expect, test } from "bun:test"
import {
  AccountId,
  Blake2256,
  decAnyMetadata,
  metadata,
  u32,
  u128,
} from "@polkadot-api/substrate-bindings"
import { getTypedCodecs } from "polkadot-api"
import {
  assetHub,
  coretime,
  relay,
} from "../../.papi/descriptors/dist/index.js"
import { StorageCodecs } from "../../src/chain/codecs.ts"
import {
  assetHubGenesis,
  coretimeGenesis,
  relayGenesis,
} from "../../src/chain/polkadot-genesis.ts"
import { toHex } from "../../src/chain/rpc.ts"
import { monitorConfig, validateConfig } from "../../src/config.ts"
import {
  loadInvariants,
  type RuntimeContext,
} from "../../src/invariants/definition.ts"
import { expect as invariantExpect } from "../../src/invariants/expect.ts"
import { storageFor } from "../../src/invariants/papi-storage.ts"
import { InvariantRunner } from "../../src/invariants/runner.ts"
import { StateStore } from "../../src/monitor/state-store.ts"
import { assetHubStorage } from "../../src/runtime/asset-hub-storage.ts"
import { InvariantRegistry } from "../../src/runtime/registry.ts"

const issuanceAddress = {
  childTrie: null,
  key: "0xc2261276cc9d1f8598ea4b6a74b15c2f57c875e4cff74148e4628f264b974c80",
} as const

function runtime(
  genesis: RuntimeContext["genesis"],
  bytes: Uint8Array,
): RuntimeContext {
  return {
    genesis,
    installed: {
      blockHash: genesis,
      codeHash: genesis,
      specName: "fixture",
      specVersion: 1,
      metadataHash: toHex(Blake2256(bytes)),
      metadata: bytes,
    },
    execution: null,
  }
}

test("a shared group evaluates independent assertions on Asset Hub and relay state", async () => {
  const chains = [assetHubGenesis, relayGenesis] as const
  const config = validateConfig(
    {
      sharedInvariants: [
        {
          chains,
          module: "../fixtures/shared-storage-invariant.ts",
          checks: [{ id: "reported-issuance" }, { id: "issuance-warning" }],
        },
      ],
      chains: chains.map((genesis) => ({
        genesis,
        label: genesis,
        rpc: "ws://localhost:9944",
        monitor: {},
      })),
    },
    import.meta.dir,
  )

  const [assetHubChain, relayChain] = config.chains
  if (!assetHubChain || !relayChain) throw new Error("Missing fixture chains")
  const projected = monitorConfig(config, assetHubChain)
  const reference = projected.invariants[0]
  if (!reference) throw new Error("Missing fixture invariant")
  await expect(
    loadInvariants({
      ...projected,
      invariants: [{ ...reference, id: "missing" }],
    }),
  ).rejects.toThrowErrorMatchingSnapshot()
  for (const [chain, descriptor, amount] of [
    [assetHubChain, assetHub, 5n],
    [relayChain, relay, 7n],
  ] as const) {
    const target = runtime(chain.genesis, await descriptor.getMetadata())
    const checks = await loadInvariants(monitorConfig(config, chain))
    const registry = new InvariantRegistry(checks)
    const runner = new InvariantRunner(new StateStore(), registry)
    try {
      const plan = registry.prepare(target, { keys: [], mainTriePrefixes: [] })
      expect(plan.watch.keys).toEqual([issuanceAddress])
      const coverage = {
        blockHash: target.installed.blockHash,
        covered: plan.watch,
      }
      const sample = {
        blockNumber: 1,
        observedAt: 1,
        previous: new Map(),
        continuous: false,
      }
      const result = runner.settle(
        plan,
        coverage,
        [{ ...issuanceAddress, value: u128.enc(amount) }],
        sample,
      )
      expect(result.results.map(({ outcome }) => outcome)).toMatchSnapshot(
        chain.label,
      )
      const invalid = runner.settle(
        plan,
        coverage,
        [{ ...issuanceAddress, value: Uint8Array.of(1) }],
        sample,
      )
      expect(invalid.results.map(({ outcome }) => outcome.kind)).toEqual([
        "execution-error",
        "execution-error",
      ])
      const deleted = runner.settle(
        plan,
        coverage,
        [{ ...issuanceAddress, value: null }],
        sample,
      )
      expect(deleted.results.map(({ outcome }) => outcome)).toEqual([
        { kind: "evaluated", status: "ok" },
        { kind: "evaluated", status: "ok" },
      ])
    } finally {
      runner.dispose()
    }
  }
})

test("concurrent check modules share a generated reference and retry a failed load", async () => {
  let loads = 0
  const descriptor = {
    ...assetHub,
    async getMetadata() {
      if (++loads === 1) throw new Error("Reference unavailable")
      return assetHub.getMetadata()
    },
  }
  await expect(
    storageFor(descriptor),
  ).rejects.toThrowErrorMatchingInlineSnapshot(`"Reference unavailable"`)
  const [first, second] = await Promise.all([
    storageFor(descriptor),
    storageFor(descriptor),
  ])
  const current = runtime(assetHubGenesis, await assetHub.getMetadata())
  const codecs = new StorageCodecs()
  expect(loads).toBe(2)
  expect(first.entries.System.Account.resolve(current, codecs)).toBe(
    second.entries.System.Account.resolve(current, codecs),
  )
})

test("typed entries keep the reference representation and reject incompatible storage layouts", async () => {
  const reference = await assetHub.getMetadata()
  const candidate = decAnyMetadata(reference)
  if (candidate.metadata.tag !== "v14") throw new Error("Expected v14 metadata")
  const { lookup } = candidate.metadata.value
  for (const type of lookup) {
    if (type.path.at(-1) === "AccountId32") type.path = ["RawAccount"]
  }
  const current = runtime(assetHubGenesis, metadata.enc(candidate))
  const codecs = new StorageCodecs()
  const source = assetHubStorage.entries.System.Account
  const address = AccountId(0).dec(new Uint8Array(32).fill(5))
  const resolved = source.resolve(current, codecs)
  expect(resolved.decodeKey(resolved.key(address))).toEqual([address])

  const balances = candidate.metadata.value.pallets.find(
    ({ name }) => name === "Balances",
  )
  const issuance = balances?.storage?.items.find(
    ({ name }) => name === "TotalIssuance",
  )
  if (!issuance) throw new Error("Missing issuance storage")
  issuance.fallback = toHex(u128.enc(1n))
  const changed = runtime(assetHubGenesis, metadata.enc(candidate))
  expect(() =>
    assetHubStorage.entries.Balances.TotalIssuance.resolve(changed, codecs),
  ).toThrowErrorMatchingSnapshot()
})

test("runtime constants follow the installed metadata and reject incompatible types", async () => {
  const reference = await coretime.getMetadata()
  const candidate = decAnyMetadata(reference)
  if (candidate.metadata.tag !== "v14") throw new Error("Expected v14 metadata")
  const broker = candidate.metadata.value.pallets.find(
    ({ name }) => name === "Broker",
  )
  const maximum = broker?.constants.find(
    ({ name }) => name === "MaxAutoRenewals",
  )
  const invalidType = candidate.metadata.value.lookup.find(
    ({ def }) => def.tag === "primitive" && def.value.tag === "u128",
  )
  if (!maximum || !invalidType) throw new Error("Missing constant metadata")
  const codecs = new StorageCodecs()
  const read = (raw: Uint8Array) =>
    codecs.u32Constant(
      runtime(coretimeGenesis, raw).installed,
      "Broker",
      "MaxAutoRenewals",
    )
  expect(read(reference)).toBe(100)
  maximum.value = toHex(u32.enc(17))
  expect(read(metadata.enc(candidate))).toBe(17)
  maximum.type = invalidType.id
  maximum.value = toHex(u128.enc(17n))
  expect(() => read(metadata.enc(candidate))).toThrowErrorMatchingSnapshot()
})

test("typed reads use FRAME defaults and require inputs to be registered before evaluation", async () => {
  const checks = assetHubStorage.checks()
  const defaults = checks("error", ({ Staking, System }) => {
    const commission = Staking.MaxCommission()
    const upgrade = System.LastRuntimeUpgrade()
    return () =>
      invariantExpect([commission(), upgrade()]).toEqual([
        1_000_000_000,
        undefined,
      ])
  })
  const late = checks(
    "error",
    ({ Balances }) =>
      () =>
        invariantExpect(Balances.TotalIssuance()()).toEqual(0n),
  )
  const target = runtime(assetHubGenesis, await assetHub.getMetadata())
  const empty = { keys: [], mainTriePrefixes: [] }
  const registry = new InvariantRegistry(
    Object.entries({ defaults, late }).map(([id, definition]) => ({
      definition,
      reference: { id, module: "/fixture", category: "general" },
    })),
  )
  const runner = new InvariantRunner(new StateStore(), registry)
  try {
    const plan = registry.prepare(target, empty)
    expect(plan.watch.keys).toHaveLength(2)
    const settled = runner.settle(
      plan,
      { blockHash: target.installed.blockHash, covered: plan.watch },
      [],
      {
        blockNumber: 1,
        observedAt: 1,
        previous: new Map(),
        continuous: false,
      },
    )
    expect(settled.results.map(({ outcome }) => outcome)).toEqual([
      { kind: "evaluated", status: "ok" },
      { kind: "execution-error", message: "Invariant execution failed" },
    ])
  } finally {
    runner.dispose()
  }
})

test("value-only aggregates reject reads of other storage inputs", async () => {
  const definition = assetHubStorage.checks()(
    "error",
    ({ Balances, System }) => {
      const issuance = Balances.TotalIssuance()
      const total = System.Account.sum(() => issuance())
      return () => invariantExpect(total()).toEqual(0n)
    },
  )
  const target = runtime(assetHubGenesis, await assetHub.getMetadata())
  const account = assetHubStorage.entries.System.Account.resolve(
    target,
    new StorageCodecs(),
  )
  const { query } = await getTypedCodecs(assetHub)
  const registry = new InvariantRegistry([
    {
      definition,
      reference: {
        id: "dependent-sum",
        module: "/fixture",
        category: "general",
      },
    },
  ])
  const runner = new InvariantRunner(new StateStore(), registry)
  try {
    const plan = registry.prepare(target, { keys: [], mainTriePrefixes: [] })
    const report = runner.settle(
      plan,
      { blockHash: target.installed.blockHash, covered: plan.watch },
      [
        {
          childTrie: null,
          key: account.key(AccountId(0).dec(new Uint8Array(32).fill(1))),
          value: query.System.Account.value.enc({
            nonce: 0,
            consumers: 0,
            providers: 1,
            sufficients: 0,
            data: { free: 1n, reserved: 0n, frozen: 0n, flags: 0n },
          }),
        },
      ],
      { blockNumber: 1, observedAt: 1, previous: new Map(), continuous: false },
    )
    expect(report.results[0]?.outcome.kind).toBe("execution-error")
  } finally {
    runner.dispose()
  }
})

// Keep these compiler assertions out of runtime execution.
export const storageTypes = assetHubStorage.checks()("error", (query) => {
  const { Balances, System } = query
  System.Account("address")
  // @ts-expect-error Unknown pallet.
  query.Missing.Account()
  // @ts-expect-error Unknown storage entry.
  System.Missing()
  // @ts-expect-error An exact map read requires key arguments.
  System.Account()
  // @ts-expect-error The account key is an SS58 string.
  System.Account(1)
  // @ts-expect-error The account key tuple has one argument.
  System.Account("address", "extra")
  // @ts-expect-error A plain entry takes no key arguments.
  Balances.TotalIssuance(1)
  // @ts-expect-error The incremental sum needs a map prefix.
  Balances.TotalIssuance.sum((value) => value)
  // @ts-expect-error The decoded account does not have this field.
  System.Account.sum(({ nonexistent }) => nonexistent)
  const marker = System.LastRuntimeUpgrade()
  return () => {
    // @ts-expect-error Optional entries can be absent.
    return invariantExpect(marker().spec_name).toEqual("fixture")
  }
})
