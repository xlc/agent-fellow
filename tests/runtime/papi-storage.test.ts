import { expect, test } from "bun:test"
import {
  AccountId,
  Blake2256,
  decAnyMetadata,
  metadata,
  u128,
} from "@polkadot-api/substrate-bindings"
import { assetHub, relay } from "../../.papi/descriptors/dist/index.js"
import { StorageCodecs } from "../../src/chain/codecs.ts"
import { toHex } from "../../src/chain/rpc.ts"
import { monitorConfig, validateConfig } from "../../src/config.ts"
import {
  loadInvariants,
  type RuntimeContext,
} from "../../src/invariants/definition.ts"
import { InvariantRunner } from "../../src/invariants/runner.ts"
import { storageSum, storageValue } from "../../src/monitor/index.ts"
import { StateStore } from "../../src/monitor/state-store.ts"
import { assetHubStorage } from "../../src/runtime/asset-hub-storage.ts"
import { assetHubGenesis } from "../../src/runtime/frame-migrations.ts"
import { InvariantRegistry } from "../../src/runtime/registry.ts"

const relayGenesis =
  "0x91b171bb158e2d3848fa23a9f1c25182fb8e20313b2c1eb49219da7a70ce90c3"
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

test("a shared generated storage definition evaluates independent Asset Hub and relay state", async () => {
  const chains = [assetHubGenesis, relayGenesis] as const
  const config = validateConfig(
    {
      sharedInvariants: [
        {
          chains,
          id: "reported-issuance",
          module: "../fixtures/shared-storage-invariant.ts",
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
      expect(result.results[0]?.outcome).toEqual({
        kind: "evaluated",
        status: "ok",
        message: String(amount),
      })
      const invalid = runner.settle(
        plan,
        coverage,
        [{ ...issuanceAddress, value: Uint8Array.of(1) }],
        sample,
      )
      expect(invalid.results[0]?.outcome.kind).toBe("execution-error")
      const deleted = runner.settle(
        plan,
        coverage,
        [{ ...issuanceAddress, value: null }],
        sample,
      )
      expect(deleted.results[0]?.outcome).toMatchObject({
        kind: "evaluated",
        message: "0",
      })
    } finally {
      runner.dispose()
    }
  }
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
  const source = assetHubStorage("System", "Account")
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
    assetHubStorage("Balances", "TotalIssuance").resolve(changed, codecs),
  ).toThrow("Unknown storage layout for Balances.TotalIssuance")
})

// Keep these compiler assertions out of runtime execution.
export function checkStorageTypes() {
  const account = assetHubStorage("System", "Account")
  const issuance = assetHubStorage("Balances", "TotalIssuance")
  storageValue(account, { args: ["address"] })
  // @ts-expect-error Unknown pallet.
  assetHubStorage("Missing", "Account")
  // @ts-expect-error Unknown storage entry.
  assetHubStorage("System", "Missing")
  // @ts-expect-error An exact map read requires key arguments.
  storageValue(account)
  // @ts-expect-error The account key is an SS58 string.
  storageValue(account, { args: [1] })
  // @ts-expect-error The account key tuple has one argument.
  storageValue(account, { args: ["address", "extra"] })
  // @ts-expect-error A plain entry takes no key arguments.
  storageValue(issuance, { args: [1] })
  // @ts-expect-error The fallback has to match the decoded value type.
  storageValue(issuance, { fallback: 0 })
  // @ts-expect-error The incremental sum needs a map prefix.
  storageSum(issuance, (value) => value)
  // @ts-expect-error The decoded account does not have this field.
  storageSum(account, ({ nonexistent }) => nonexistent)
}
