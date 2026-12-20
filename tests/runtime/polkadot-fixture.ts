import { expect } from "bun:test"
import { AccountId, Blake2256 } from "@polkadot-api/substrate-bindings"
import { getTypedCodecs } from "polkadot-api"
import {
  assetHub,
  collectives,
  coretime,
  people,
  relay,
} from "../../.papi/descriptors/dist/index.js"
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

export type FixtureAccount = [
  providers: number,
  consumers: number,
  sufficients: number,
  state?: { nonce?: number; free?: bigint; reserved?: bigint; frozen?: bigint },
]

type Encoder<T = unknown> = { enc(value: T): Uint8Array }
type StorageQuery = Record<
  string,
  Record<string, { args: Encoder<unknown[]>; value: Encoder }>
>

export const runtimes = [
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

export async function fixture(genesis: Hex, checks: InvariantGroup) {
  const profile = runtimes.find((runtime) => runtime.genesis === genesis)
  if (!profile) throw new Error("Missing runtime fixture")
  const { descriptor, specName } = profile
  const metadata = await descriptor.getMetadata()
  const installed = {
    blockHash: genesis,
    metadata,
    metadataHash: toHex(Blake2256(metadata)),
    codeHash: toHex(new Uint8Array(32)),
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
    [Symbol.dispose]: () => runner.dispose(),
    runner,
    runtime,
    withCodeHash: (codeHash: Hex) => ({
      ...runtime,
      installed: { ...installed, codeHash },
    }),
    row,
    key,
    rows<Q extends StorageQuery>(query: Q) {
      return <P extends keyof Q & string, E extends keyof Q[P] & string>(
        pallet: P,
        entry: E,
        args: Parameters<Q[P][E]["args"]["enc"]>[0],
        value: Parameters<Q[P][E]["value"]["enc"]>[0],
      ) => {
        const codec = query[pallet]?.[entry]
        if (!codec) throw new Error(`Missing codec for ${pallet}.${entry}`)
        return row(key(pallet, entry, ...args), codec.value.enc(value))
      }
    },
    address,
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
    reserved(id: number, reserved: bigint) {
      return this.account(id, [1, 0, 0, { reserved }])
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
    expectOk(rows: StorageChange[], target?: RuntimeContext) {
      expect(this.run(rows, target)).toEqual(Object.keys(checks).map(() => ok))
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
      previous = results.observations
      return results.results.map(({ outcome }) => outcome)
    },
  }
}

export const ok = { kind: "evaluated", status: "ok" } as const

export function remove(row: StorageChange): StorageChange {
  return { ...row, value: null }
}

export const sessionReason = {
  type: "Session",
  value: { type: "Keys", value: undefined },
} as const

export const poolReason = {
  type: "NominationPools",
  value: { type: "PoolMinBalance", value: undefined },
} as const

export function location(parents: number) {
  return { parents, interior: { type: "Here", value: undefined } } as const
}

export const wrappedReason = {
  type: "Coinage",
  value: { type: "Wrapped", value: undefined },
} as const

export function proxyGrant<T extends "Any" | "NonTransfer" | "CancelProxy">(
  delegate: string,
  type: T,
  delay = 0,
) {
  return { delegate, proxy_type: { type, value: undefined }, delay }
}

export function assetDetails(
  owner: string,
  accounts = 0,
  sufficients = accounts,
  destroying = false,
) {
  return {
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
      type: destroying ? ("Destroying" as const) : ("Live" as const),
      value: undefined,
    },
  }
}
