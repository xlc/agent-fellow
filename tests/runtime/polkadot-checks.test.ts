import { expect, test } from "bun:test"
import {
  AccountId,
  Blake2256,
  decAnyMetadata,
  metadata,
} from "@polkadot-api/substrate-bindings"
import { getTypedCodecs } from "polkadot-api"
import {
  assetHub,
  collectives,
  coretime,
  people,
  relay,
} from "../../.papi/descriptors/dist/index.js"
import { assetSufficientAccounts } from "../../checks/asset-hub/asset-sufficient-accounts.ts"
import { assetConversionPools } from "../../checks/shared/asset-conversion.ts"
import { assetHolderChecks } from "../../checks/shared/asset-holder.ts"
import {
  assetHubLedgers,
  peopleLedgers,
} from "../../checks/shared/asset-ledger.ts"
import { balanceReasonChecks } from "../../checks/shared/balance-reasons.ts"
import {
  disabledValidatorBounds,
  disabledValidatorOrder,
} from "../../checks/shared/disabled-validators.ts"
import {
  parachainMessageQueue,
  relayMessageQueue,
} from "../../checks/shared/message-queue.ts"
import { migrationHealth } from "../../checks/shared/migration-health.ts"
import * as blockProduction from "../../checks/shared/parachain-block-production.ts"
import * as parachainConsensus from "../../checks/shared/parachain-consensus.ts"
import { parachainForwardBlockBounds } from "../../checks/shared/parachain-forwarding.ts"
import * as parachainMessaging from "../../checks/shared/parachain-messaging.ts"
import {
  preimageIntegrity,
  whitelistPreimageRequests,
} from "../../checks/shared/preimage.ts"
import * as proxyAndMultisig from "../../checks/shared/proxy-and-multisig.ts"
import {
  assetHubV271CodeHash,
  peopleV271CodeHash,
} from "../../checks/shared/reference-runtimes.ts"
import {
  ambassadorReferendaIntegrity,
  fellowshipReferendaIntegrity,
  referendaIntegrity,
} from "../../checks/shared/referenda.ts"
import {
  assetHubScheduler,
  collectivesScheduler,
} from "../../checks/shared/scheduler.ts"
import {
  parachainSessionKeys,
  relaySessionKeys,
} from "../../checks/shared/session-keys.ts"
import {
  accountConsumerReferences,
  accountExistenceReferences,
} from "../../checks/shared/system.ts"
import { totalIssuance } from "../../checks/shared/total-issuance.ts"
import {
  ambassadorTreasury,
  assetHubTreasury,
  fellowshipTreasury,
} from "../../checks/shared/treasury.ts"
import {
  parachainXcm,
  relayXcm,
  xcmAuthorizedAliases,
  xcmBridgeFeeFactor,
} from "../../checks/shared/xcm.ts"
import { StorageCodecs } from "../../src/chain/codecs.ts"
import {
  assetHubGenesis,
  collectivesGenesis,
  coretimeGenesis,
  peopleGenesis,
  relayGenesis,
} from "../../src/chain/polkadot-genesis.ts"
import { fromHex, toHex } from "../../src/chain/rpc.ts"
import type { Hex } from "../../src/chain/source.ts"
import {
  type FixtureAccount,
  fixture,
  ok,
  poolReason,
  referenceCodeHash,
  remove,
  runtimes,
  sessionReason,
} from "./polkadot-fixture.ts"

test("compatible chains can run account checks alongside genesis-scoped checks", async () => {
  using f = await fixture(assetHubGenesis, {
    accountExistenceReferences,
    accountConsumerReferences,
    disabledValidatorBounds,
    disabledValidatorOrder,
    assetSufficientAccounts,
    totalIssuance,
  })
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
})

test("reference runtimes select the expected shared checks", async () => {
  for (const { genesis, specName } of runtimes) {
    const isRelay = genesis === relayGenesis
    const xcm = isRelay ? relayXcm : parachainXcm
    const checks = {
      accountExistenceReferences,
      accountConsumerReferences,
      disabledValidatorBounds,
      disabledValidatorOrder,
      assetSufficientAccounts,
      xcmVersionKeys: xcm.xcmVersionKeys,
      ...parachainConsensus,
      ...blockProduction,
      parachainForwardBlockBounds,
      whitelistPreimageRequests,
      preimageIntegrity,
      migrationHealth,
    }
    using f = await fixture(genesis, checks)
    const names = Object.keys(checks)
    expect(
      Object.fromEntries(
        f.run([f.ready]).map(({ kind }, index) => [names[index], kind]),
      ),
    ).toMatchSnapshot(specName)
  }
})

test("both account reference checks match a full state calculation", async () => {
  using f = await fixture(assetHubGenesis, {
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
    const orphaned = [...accounts].flatMap(([id, [providers, consumers]]) =>
      consumers > 0 && providers === 0
        ? [{ account: f.address(id), providers, consumers }]
        : [],
    )
    const unreferenced = funded.length - existing.length
    const [existence, consumer] = f.run([
      f.ready,
      ...updates.map(([id, refs]) => f.account(id, refs)),
    ])
    expect(existence).toEqual(
      unreferenced === 0
        ? ok
        : {
            kind: "evaluated",
            status: "warning",
            message: `Expected 0n, received ${unreferenced}n`,
          },
    )
    if (orphaned.length === 0) {
      expect(consumer).toEqual(ok)
      return
    }
    const sampleSize = Math.min(orphaned.length, 5)
    expect(consumer).toMatchObject({
      kind: "evaluated",
      status: "error",
      details: {
        count: orphaned.length,
        truncated: orphaned.length > sampleSize,
      },
    })
    const details = consumer?.kind === "evaluated" && consumer.details
    if (!details || typeof details !== "object" || Array.isArray(details))
      throw new Error("Missing account reference evidence")
    const samples = details.accounts
    if (!Array.isArray(samples)) throw new Error("Missing account samples")
    expect(samples).toHaveLength(sampleSize)
    expect(new Set(samples.map((sample) => JSON.stringify(sample))).size).toBe(
      sampleSize,
    )
    expect(orphaned).toEqual(expect.arrayContaining(samples))
  }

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
  compare([[2, [0, 3, 1]]])
  compare([
    [1, [0, 1, 0]],
    [2, [0, 2, 1]],
    [3, [0, 0, 0, { nonce: 8 }]],
    [5, null],
    [6, [0, 0, 1, { frozen: 1n }]],
  ])
  compare([
    [1, null],
    [2, [1, 1, 0]],
  ])
  const extraAccounts = [7, 8, 9, 10, 11, 12]
  compare(extraAccounts.map((id) => [id, [0, 1, 0]]))
  const invalid = f.account(13, [0, 1, 0])
  const invalidKey = f.row(`${invalid.key}00`, invalid.value)
  expect(f.run([invalidKey])[1]).toMatchObject({ kind: "execution-error" })
  expect(f.run([remove(invalidKey)])[1]).toMatchObject({
    kind: "evaluated",
    status: "error",
    details: { count: extraAccounts.length },
  })
  compare(extraAccounts.map((id) => [id, null]))
  expect(f.runner.sdk.counters.prefixScans).toBe(scans)
})

test("disabled validator indices stay ordered and within the active set", async () => {
  using f = await fixture(relayGenesis, {
    disabledValidatorBounds,
    disabledValidatorOrder,
  })
  expect(f.run([f.ready, f.validators, f.disabled(0)])).toEqual([ok, ok])
  expect(f.run([f.disabled(2, 0)])).toMatchSnapshot(
    "out of bounds and out of order",
  )
  expect(f.run([f.disabled(1, 1)])[1]).toMatchObject({ status: "error" })
  expect(f.run([f.disabled(0, 1)])).toEqual([ok, ok])
})

test("parachain consensus detects inconsistent queued keys, authorities and collators", async () => {
  using f = await fixture(assetHubGenesis, parachainConsensus)
  const { query } = await getTypedCodecs(assetHub)
  const [one, two] = [f.address(1), f.address(2)] as const
  const authority = `0x${"01".repeat(32)}` as const
  const { Session, Aura, Timestamp, CollatorSelection } = query
  const snapshot = (valid: boolean) => [
    f.ready,
    f.row(
      f.key("Session", "QueuedKeys"),
      Session.QueuedKeys.value.enc([
        [one, authority],
        [valid ? two : one, authority],
      ]),
    ),
    f.row(f.key("Timestamp", "Now"), Timestamp.Now.value.enc(12_000n)),
    f.row(
      f.key("Aura", "Authorities"),
      Aura.Authorities.value.enc(valid ? [authority] : []),
    ),
    f.row(
      f.key("CollatorSelection", "CandidateList"),
      CollatorSelection.CandidateList.value.enc([
        { who: one, deposit: 20n },
        { who: valid ? two : one, deposit: valid ? 20n : 10n },
      ]),
    ),
    f.row(
      f.key("CollatorSelection", "Invulnerables"),
      CollatorSelection.Invulnerables.value.enc(
        valid ? [one, two] : [two, one],
      ),
    ),
  ]
  expect(f.run([f.ready])).toEqual(Array(5).fill(ok))
  expect(
    f
      .run(snapshot(false))
      .map((outcome) => outcome.kind === "evaluated" && outcome.status),
  ).toEqual(Array(5).fill("error"))
  expect(f.run(snapshot(true))).toEqual(Array(5).fill(ok))
})

test("forwarding uses current relay validation data and falls back to the saved relay height", async () => {
  const genesis = coretimeGenesis
  using f = await fixture(coretimeGenesis, { parachainForwardBlockBounds })
  const { query } = await getTypedCodecs(coretime)
  const forward = f.row(
    f.key("AccumulateForward", "LastForwardBlock"),
    query.AccumulateForward.LastForwardBlock.value.enc(7),
  )
  const saved = f.row(
    f.key("ParachainSystem", "LastRelayChainBlockNumber"),
    query.ParachainSystem.LastRelayChainBlockNumber.value.enc(6),
  )
  const current = f.row(
    f.key("ParachainSystem", "ValidationData"),
    query.ParachainSystem.ValidationData.value.enc({
      parent_head: new Uint8Array(),
      relay_parent_number: 7,
      relay_parent_storage_root: genesis,
      max_pov_size: 1,
    }),
  )
  expect(f.run([f.ready, saved, forward, current])).toEqual([ok])
  expect(f.run([remove(current)])[0]).toMatchObject({
    kind: "evaluated",
    status: "error",
  })
  expect(f.run([remove(forward)])).toEqual([ok])
})

test.each(runtimes)(
  "balances checks decode chain-local reason variants on $specName",
  async ({ genesis, descriptor }) => {
    const checks = Object.fromEntries(
      Object.entries(await balanceReasonChecks(descriptor, genesis)).filter(
        ([name]) => name.endsWith("Reasons"),
      ),
    )
    using f = await fixture(genesis, checks)
    const { query } = await getTypedCodecs(descriptor)
    const account = f.address(1)
    const holds = f.key("Balances", "Holds", account)
    const entries = [
      { id: sessionReason, amount: 1n },
      { id: sessionReason, amount: 2n },
    ]
    const freezes =
      genesis === relayGenesis || genesis === assetHubGenesis
        ? [
            f.row(
              f.key("Balances", "Freezes", account),
              query.Balances.Freezes.value.enc([
                { id: poolReason, amount: 1n },
                { id: poolReason, amount: 2n },
              ]),
            ),
          ]
        : []
    expect(f.run([f.ready])).toEqual(
      Array(Object.keys(checks).length).fill({
        kind: "evaluated",
        status: "ok",
      }),
    )
    expect(
      f.run([
        f.row(holds, query.Balances.Holds.value.enc(entries)),
        ...freezes,
      ]),
    ).toEqual(
      Array(Object.keys(checks).length).fill({
        kind: "evaluated",
        status: "error",
        message: "Expected 0n, received 1n",
      }),
    )
    const scans = f.runner.sdk.counters.prefixScans
    expect(f.run([f.row(holds, null), ...freezes.map(remove)])).toEqual(
      Array(Object.keys(checks).length).fill({
        kind: "evaluated",
        status: "ok",
      }),
    )
    expect(f.runner.sdk.counters.prefixScans).toBe(scans)
  },
)

test.each(
  runtimes.filter(
    ({ genesis }) => genesis === assetHubGenesis || genesis === peopleGenesis,
  ),
)(
  "balance joins track changes to source and account rows on $specName",
  async ({ genesis, descriptor }) => {
    const checks = Object.fromEntries(
      Object.entries(await balanceReasonChecks(descriptor, genesis)).filter(
        ([name]) => name.endsWith("Covered"),
      ),
    )
    using f = await fixture(genesis, checks)
    const { query } = await getTypedCodecs(descriptor)
    const account = f.address(1)
    const hold = (amount: bigint) =>
      f.row(
        f.key("Balances", "Holds", account),
        amount === 0n
          ? null
          : query.Balances.Holds.value.enc([{ id: sessionReason, amount }]),
      )
    const lock = (amount: bigint) =>
      f.row(
        f.key("Balances", "Locks", account),
        amount === 0n
          ? null
          : query.Balances.Locks.value.enc([
              {
                id: "0x0000000000000000",
                amount,
                reasons: { type: "All", value: undefined },
              },
            ]),
      )
    const scenarios = [
      { holds: 8n, locks: 10n, account: null },
      { holds: 8n, locks: 10n, account: { reserved: 8n, frozen: 10n } },
      { holds: 8n, locks: 11n, account: { reserved: 7n, frozen: 10n } },
      { holds: 0n, locks: 0n, account: null },
    ]
    for (const sample of scenarios) {
      const outcomes = f.run([
        f.ready,
        hold(sample.holds),
        lock(sample.locks),
        f.account(1, sample.account ? [1, 0, 0, sample.account] : null),
      ])
      const expected = [
        sample.holds > (sample.account?.reserved ?? 0n),
        sample.locks > (sample.account?.frozen ?? 0n),
      ]
      expect(
        outcomes.map(
          (outcome) =>
            outcome.kind === "evaluated" && outcome.status === "error",
        ),
      ).toEqual(expected)
      expect(outcomes.map(({ kind }) => kind)).toEqual([
        "evaluated",
        "evaluated",
      ])
    }
    f.run([hold(1n), lock(1n)])
    const { projections } = f.runner.sdk.counters
    f.run([f.account(2, [1, 0, 0, { reserved: 1n, frozen: 1n }])])
    expect(f.runner.sdk.counters.projections).toBe(projections)

    if (genesis === relayGenesis || genesis === assetHubGenesis) {
      const freeze = f.row(
        f.key("Balances", "Freezes", account),
        query.Balances.Freezes.value.enc([{ id: poolReason, amount: 2n }]),
      )
      const balance = (frozen: bigint) =>
        f.account(1, [1, 0, 0, { reserved: 1n, frozen }])
      expect(f.run([freeze, balance(1n)])[1]).toMatchObject({
        kind: "evaluated",
        status: "error",
      })
      expect(f.run([balance(2n)])[1]).toEqual({
        kind: "evaluated",
        status: "ok",
      })
    }
  },
)

test.each([assetHubGenesis, peopleGenesis] as const)(
  "asset holder totals and accounts agree with a full comparison on %s",
  async (genesis) => {
    const { assetHolderTotals, assetHolderAccounts } =
      assetHolderChecks(genesis)
    using f = await fixture(genesis, { assetHolderTotals, assetHolderAccounts })
    const hub = genesis === assetHubGenesis
    const { query: hubQuery } = await getTypedCodecs(assetHub)
    const { query: peopleQuery } = await getTypedCodecs(people)
    const query = hub ? hubQuery : peopleQuery
    const asset = hub
      ? 1
      : { parents: 0, interior: { type: "Here", value: undefined } }
    const owner = f.address(1)
    const holds = f.key("AssetsHolder", "Holds", asset, owner)
    const total = f.key("AssetsHolder", "BalancesOnHold", asset, owner)
    const account = f.key("Assets", "Account", asset, owner)
    const coinage = {
      type: "Coinage",
      value: { type: "Wrapped", value: undefined },
    } as const
    const encodedHolds = (amounts: readonly bigint[]) =>
      hub
        ? hubQuery.AssetsHolder.Holds.value.enc(
            amounts.map((amount) => ({ id: sessionReason, amount })),
          )
        : peopleQuery.AssetsHolder.Holds.value.enc(
            amounts.map((amount) => ({ id: coinage, amount })),
          )
    const accountValue = query.Assets.Account.value.enc({
      balance: 1n,
      reason: { type: "Sufficient", value: undefined },
      status: { type: "Liquid", value: undefined },
    })
    for (const [records, stored, hasAccount] of [
      [null, null, false],
      [[2n, 3n], null, false],
      [[2n, 3n], 5n, false],
      [[2n, 3n], 5n, true],
      [null, 5n, true],
      [[0n], 0n, false],
      [[0n], null, false],
    ] as const) {
      const rows = [
        f.ready,
        f.row(holds, records === null ? null : encodedHolds(records)),
        f.row(
          total,
          stored === null
            ? null
            : query.AssetsHolder.BalancesOnHold.value.enc(stored),
        ),
        f.row(account, hasAccount ? accountValue : null),
      ]
      const sum =
        records?.reduce((acc: bigint, amount) => acc + amount, 0n) ?? 0n
      const expected = [
        stored !== (sum === 0n ? null : sum),
        stored !== null && stored > 0n && !hasAccount,
      ]
      expect(
        f
          .run(rows)
          .map((outcome) =>
            outcome.kind === "evaluated" ? outcome.status : outcome.kind,
          ),
      ).toEqual(expected.map((failure) => (failure ? "error" : "ok")))
    }
  },
)

test.each([assetHubGenesis, peopleGenesis] as const)(
  "asset conversion checks maintain LP membership and bounds on %s",
  async (genesis) => {
    using f = await fixture(genesis, { assetConversionPools })
    const { query } = await getTypedCodecs(assetHub)
    const location = (parents: number) => ({
      parents,
      interior: { type: "Here", value: undefined },
    })
    const key = (store: "Pools" | "PoolFees", left: number, right: number) =>
      f.key("AssetConversion", store, [location(left), location(right)])
    const pool = (left: number, right: number, id: number | null) =>
      f.row(
        key("Pools", left, right),
        id === null ? null : query.AssetConversion.Pools.value.enc(id),
      )
    const fee = (left: number, right: number, value: number | null) =>
      f.row(
        key("PoolFees", left, right),
        value === null ? null : query.AssetConversion.PoolFees.value.enc(value),
      )
    const next = (id: number | null) =>
      f.row(
        f.key("AssetConversion", "NextPoolAssetId"),
        id === null
          ? null
          : query.AssetConversion.NextPoolAssetId.value.enc(id),
      )
    expect(f.run([f.ready])).toEqual([ok])
    expect(
      f.run([
        pool(0, 0, 8),
        pool(0, 1, 8),
        pool(0, 2, 3),
        fee(0, 3, 1),
        next(8),
      ]),
    ).toMatchSnapshot(
      "duplicate asset, same-asset pair, missing assets, stale fee, and next id",
    )
    expect(
      f.run([
        pool(0, 0, null),
        fee(0, 3, null),
        f.asset(8, 1, 1, false, "PoolAssets"),
        f.asset(3, 1, 1, false, "PoolAssets"),
        next(9),
      ]),
    ).toEqual([ok])
    const { projections } = f.runner.sdk.counters
    expect(f.run([next(8)])[0]).toMatchObject({
      kind: "evaluated",
      status: "error",
    })
    expect(f.runner.sdk.counters.projections).toBe(projections)
    expect(f.run([pool(0, 1, null), next(4)])).toEqual([ok])
    expect(f.run([pool(0, 2, null), next(null)])).toEqual([ok])
  },
)

const localAsset = { parents: 0, interior: { type: "Here", value: undefined } }

test.each([
  [assetHubGenesis, "Assets", 1, assetHubLedgers.assetLedger],
  [assetHubGenesis, "PoolAssets", 1, assetHubLedgers.poolAssetLedger],
  [
    assetHubGenesis,
    "ForeignAssets",
    localAsset,
    assetHubLedgers.foreignAssetLedger,
  ],
  [peopleGenesis, "Assets", localAsset, peopleLedgers.assetLedger],
  [peopleGenesis, "PoolAssets", 1, peopleLedgers.poolAssetLedger],
] as const)(
  "asset ledgers reconcile counters, supply and references on %s %s",
  async (genesis, pallet, id, assetLedger) => {
    using f = await fixture(genesis, { assetLedger })
    const { query } = await getTypedCodecs(assetHub)
    const owner = f.address(1)
    const spender = f.address(2)
    const asset = (
      supply: bigint,
      accounts: number,
      sufficients: number,
      approvals: number,
      destroying = false,
    ) =>
      f.row(
        f.key(pallet, "Asset", id),
        query.Assets.Asset.value.enc({
          owner,
          issuer: owner,
          admin: owner,
          freezer: owner,
          supply,
          accounts,
          sufficients,
          approvals,
          deposit: 0n,
          min_balance: 1n,
          is_sufficient: true,
          status: {
            type: destroying ? "Destroying" : "Live",
            value: undefined,
          },
        }),
      )
    const child = (
      entry: string,
      value: Uint8Array | null,
      ...args: unknown[]
    ) => f.row(f.key(pallet, entry, id, ...args), value)
    const account = child(
      "Account",
      query.Assets.Account.value.enc({
        balance: 4n,
        status: { type: "Liquid", value: undefined },
        reason: { type: "Sufficient", value: undefined },
      }),
      owner,
    )
    const approval = child(
      "Approvals",
      query.Assets.Approvals.value.enc({ amount: 1n, deposit: 0n }),
      owner,
      spender,
    )
    const metadata = child(
      "Metadata",
      query.Assets.Metadata.value.enc({
        deposit: 0n,
        name: new Uint8Array(),
        symbol: new Uint8Array(),
        decimals: 1,
        is_frozen: false,
      }),
    )
    const reserves = child("Reserves", query.Assets.Reserves.value.enc([]))
    const held = pallet === "Assets" ? 2n : 0n
    const heldRows =
      held === 0n
        ? []
        : [
            f.row(
              f.key("AssetsHolder", "BalancesOnHold", id, owner),
              query.AssetsHolder.BalancesOnHold.value.enc(held),
            ),
          ]
    const children = [account, approval, metadata, reserves, ...heldRows]
    expect(f.run([f.ready])).toEqual([ok])
    expect(f.run(children)).toMatchSnapshot(
      "orphan account, approval, metadata, and reserves",
    )
    expect(f.run([asset(4n + held, 1, 1, 1)])).toEqual([ok])
    for (const invalid of [
      asset(3n + held, 1, 1, 1),
      asset(4n + held, 2, 1, 1),
      asset(4n + held, 1, 0, 1),
      asset(4n + held, 1, 1, 0),
    ]) {
      expect(f.run([invalid])[0]).toMatchObject({
        kind: "evaluated",
        status: "error",
      })
    }
    expect(f.run([asset(0n, 0, 0, 0, true)])).toEqual([ok])
    expect(f.run(children.map(remove))).toEqual([ok])
    expect(f.run([asset(0n, 0, 0, 0)])).toEqual([ok])
  },
)

test.each([
  [assetHubGenesis, assetHub, assetHubScheduler],
  [collectivesGenesis, collectives, collectivesScheduler],
] as const)(
  "scheduler tracks named tasks and live retry slots on %s",
  async (genesis, descriptor, scheduler) => {
    using f = await fixture(genesis, { scheduler })
    const {
      query: { Scheduler },
    } = await getTypedCodecs(descriptor)
    const name = `0x${"5a".repeat(32)}` as const
    const agenda = (maybe_id: typeof name | undefined) =>
      f.row(
        f.key("Scheduler", "Agenda", 12),
        Scheduler.Agenda.value.enc([
          undefined,
          {
            maybe_id,
            priority: 0,
            call: { type: "Inline", value: new Uint8Array() },
            maybe_periodic: undefined,
            origin: {
              type: "system",
              value: { type: "Root", value: undefined },
            },
          },
        ]),
      )
    const lookup = (slot: number) =>
      f.row(
        f.key("Scheduler", "Lookup", name),
        Scheduler.Lookup.value.enc([12, slot]),
      )
    const retry = (slot: number, remaining: number) =>
      f.row(
        f.key("Scheduler", "Retries", [12, slot]),
        Scheduler.Retries.value.enc({
          total_retries: 2,
          remaining,
          period: 1,
        }),
      )
    expect(f.run([f.ready])).toEqual([ok])
    expect(
      f.run([agenda(name), lookup(0), retry(1, 3), retry(0, 1)]),
    ).toMatchSnapshot("stale name and invalid retry rows")
    expect(f.run([lookup(1), retry(1, 2), remove(retry(0, 1))])).toEqual([ok])
    expect(f.run([agenda(undefined), remove(lookup(1))])).toEqual([ok])
    expect(f.run([remove(agenda(undefined))])[0]).toMatchObject({
      kind: "evaluated",
      status: "error",
    })
    expect(f.run([remove(retry(1, 2))])).toEqual([ok])
  },
)

const abcHash =
  "0xbddd813c634239723171ef3fee98579b94964e3bb1cb3e427262c8c068d52319"

test("preimage verification hashes the decoded bytes and resolves known-length requests", async () => {
  using f = await fixture(relayGenesis, { preimageIntegrity })
  const {
    query: { Preimage },
  } = await getTypedCodecs(assetHub)
  const bytes = (value: string | null, length = 3) =>
    f.row(
      f.key("Preimage", "PreimageFor", [abcHash, length]),
      value === null
        ? null
        : Preimage.PreimageFor.value.enc(new TextEncoder().encode(value)),
    )
  const request = (maybe_len: number | undefined) =>
    f.row(
      f.key("Preimage", "RequestStatusFor", abcHash),
      Preimage.RequestStatusFor.value.enc({
        type: "Requested",
        value: { maybe_len, count: 1, maybe_ticket: undefined },
      }),
    )
  expect(f.run([f.ready, request(undefined)])).toEqual([ok])
  expect(f.run([request(3)])).toMatchSnapshot("requested bytes are absent")
  expect(f.run([bytes("xyz"), bytes("abc", 4)])).toMatchSnapshot(
    "wrong content hash and length",
  )
  expect(f.run([bytes("abc"), bytes(null, 4)])).toEqual([ok])
  const before = f.runner.sdk.counters
  expect(f.run([request(undefined)])).toEqual([ok])
  expect(f.runner.sdk.counters.projections - before.projections).toBe(1)
  expect(f.run([bytes(null)])).toEqual([ok])
  expect(f.runner.sdk.counters.prefixScans).toBe(before.prefixScans)
})

test("whitelist checks positive migrated and unmigrated preimage requests", async () => {
  using f = await fixture(assetHubGenesis, { whitelistPreimageRequests })
  const {
    query: { Preimage },
  } = await getTypedCodecs(assetHub)
  const call = f.row(
    f.key("Whitelist", "WhitelistedCall", abcHash),
    new Uint8Array(),
  )
  const current = (count: number) =>
    f.row(
      f.key("Preimage", "RequestStatusFor", abcHash),
      Preimage.RequestStatusFor.value.enc({
        type: "Requested",
        value: { maybe_len: undefined, count, maybe_ticket: undefined },
      }),
    )
  const unmigrated = f.row(
    f.key("Preimage", "StatusFor", abcHash),
    Preimage.StatusFor.value.enc({
      type: "Requested",
      value: { len: undefined, count: 1, deposit: undefined },
    }),
  )
  expect(f.run([f.ready, call])).toMatchSnapshot(
    "whitelisted hash with no request",
  )
  expect(f.run([unmigrated])).toEqual([ok])
  expect(f.run([remove(unmigrated), current(1)])).toEqual([ok])
  expect(f.run([current(0)])[0]).toMatchObject({
    kind: "evaluated",
    status: "error",
  })
  expect(f.run([remove(call)])).toEqual([ok])
})

test.each([
  ["Treasury", assetHubGenesis, assetHubTreasury],
  ["FellowshipTreasury", collectivesGenesis, fellowshipTreasury],
  ["AmbassadorTreasury", collectivesGenesis, ambassadorTreasury],
] as const)(
  "treasury checks verify payout windows, allocated IDs and proposals in %s",
  async (pallet, genesis, check) => {
    using f = await fixture(genesis, { check })
    const { query: hub } = await getTypedCodecs(assetHub)
    const { query: councils } = await getTypedCodecs(collectives)
    const treasury = hub.Treasury
    const here = {
      parents: 0,
      interior: { type: "Here", value: undefined },
    } as const
    const counter = (next: number) =>
      f.row(f.key(pallet, "SpendCount"), treasury.SpendCount.value.enc(next))
    const proposal = f.row(
      f.key(pallet, "Proposals", 6),
      treasury.Proposals.value.enc({
        proposer: f.address(1),
        beneficiary: f.address(2),
        value: 10n,
        bond: 0n,
      }),
    )
    const approved = f.row(
      f.key(pallet, "Approvals"),
      treasury.Approvals.value.enc([6]),
    )
    const spend = (id: number, expire_at: number) => {
      const fields = {
        asset_kind: { type: "V5", value: { location: here, asset_id: here } },
        amount: 100n,
        valid_from: 10,
        expire_at,
        status: { type: "Pending", value: undefined },
      } as const
      const encoded =
        pallet === "Treasury"
          ? treasury.Spends.value.enc({
              ...fields,
              beneficiary: {
                type: "V5",
                value: { location: here, account_id: here },
              },
            })
          : councils[pallet].Spends.value.enc({
              ...fields,
              beneficiary: { type: "V5", value: here },
            })
      return f.row(f.key(pallet, "Spends", id), encoded)
    }
    expect(f.run([f.ready])).toEqual([ok])
    expect(
      f.run([counter(8), spend(4, 11), spend(8, 10), approved]),
    ).toMatchSnapshot(
      "unallocated spend ID without a payout window and orphaned approval",
    )
    expect(f.run([counter(9), spend(8, 11), proposal])).toEqual([ok])
    expect(f.run([counter(7), remove(spend(8, 11))])).toEqual([ok])
    expect(f.run([remove(counter(7))])[0]).toMatchObject({
      kind: "evaluated",
      status: "error",
    })
  },
)

test.each([
  [assetHubGenesis, assetHub],
  [collectivesGenesis, collectives],
  [coretimeGenesis, coretime],
  [peopleGenesis, people],
] as const)(
  "parachain messaging checks track segment updates and exact page coverage on %s",
  async (genesis, descriptor) => {
    using f = await fixture(genesis, parachainMessaging)
    const { query } = await getTypedCodecs(descriptor)
    const { ParachainSystem, XcmpQueue } = query
    type UsedBandwidth = Parameters<
      typeof ParachainSystem.AggregatedUnincludedSegment.value.enc
    >[0]["used_bandwidth"]
    const useBandwidth = (
      count: number,
      bytes: number,
      para: number,
    ): UsedBandwidth => ({
      ump_msg_count: count,
      ump_total_bytes: bytes,
      hrmp_outgoing: [[para, { msg_count: count, total_bytes: bytes }]],
    })
    const segment = f.row(
      f.key("ParachainSystem", "UnincludedSegment"),
      ParachainSystem.UnincludedSegment.value.enc([
        { used_bandwidth: useBandwidth(3, 9, 10) },
        { used_bandwidth: useBandwidth(1, 2, 10) },
      ]),
    )
    const tracker = (bytes: number, para: number) =>
      f.row(
        f.key("ParachainSystem", "AggregatedUnincludedSegment"),
        ParachainSystem.AggregatedUnincludedSegment.value.enc({
          used_bandwidth: useBandwidth(4, bytes, para),
          hrmp_watermark: 5,
          consumed_go_ahead_signal: undefined,
        }),
      )
    const thresholds = (resume_threshold: number) =>
      f.row(
        f.key("XcmpQueue", "QueueConfig"),
        XcmpQueue.QueueConfig.value.enc({
          resume_threshold,
          suspend_threshold: 8,
          drop_threshold: 10,
        }),
      )
    const channel = (
      recipient: number,
      first_index: number,
      last_index: number,
    ) => ({
      recipient,
      first_index,
      last_index,
      state: { type: "Ok", value: undefined } as const,
      signals_exist: true,
      flags: 0,
      queued_bytes: 8,
    })
    const status = (...channels: ReturnType<typeof channel>[]) =>
      f.row(
        f.key("XcmpQueue", "OutboundXcmpStatus"),
        XcmpQueue.OutboundXcmpStatus.value.enc(channels),
      )
    const page = (recipient: number, index: number) =>
      f.row(
        f.key("XcmpQueue", "OutboundXcmpMessages", recipient, index),
        XcmpQueue.OutboundXcmpMessages.value.enc(new Uint8Array([0])),
      )
    const okResults = Array(3).fill(ok)
    expect(f.run([f.ready])).toEqual(okResults)
    expect(
      f.run([
        segment,
        tracker(10, 20),
        thresholds(8),
        status(channel(10, 7, 9), channel(10, 9, 7)),
        page(10, 7),
        page(10, 9),
        page(20, 8),
      ]),
    ).toMatchSnapshot("invalid counters, thresholds and recipient ranges")
    const channels = status(channel(10, 7, 9), channel(20, 8, 9))
    expect(
      f.run([tracker(11, 10), thresholds(7), channels])[1],
    ).toMatchSnapshot("matching page count with a gap and an out-of-range page")
    expect(f.run([page(10, 8), remove(page(10, 9))])).toEqual(okResults)
    expect(
      f.run([
        status(channel(10, 8, 9)),
        remove(page(10, 7)),
        remove(page(20, 8)),
      ]),
    ).toEqual(okResults)
    expect(
      f.run([
        remove(segment),
        remove(tracker(11, 10)),
        remove(status()),
        remove(page(10, 8)),
      ]),
    ).toEqual(okResults)
  },
)

test.each([
  [assetHubGenesis, parachainMessageQueue],
  [relayGenesis, relayMessageQueue],
] as const)(
  "message queue reconciles ready rings and all retained messages on %s",
  async (genesis, check) => {
    using f = await fixture(genesis, { check })
    const { query: hub } = await getTypedCodecs(assetHub)
    const { query: relayQuery } = await getTypedCodecs(relay)
    const relayOrigin = (id: number) =>
      ({ type: "Ump", value: { type: "Para", value: id } }) as const
    const paraOrigin = (id: number) => ({ type: "Sibling", value: id }) as const
    const isRelay = genesis === relayGenesis
    const origin = isRelay ? relayOrigin : paraOrigin
    const head = f.row(
      f.key("MessageQueue", "ServiceHead"),
      isRelay
        ? relayQuery.MessageQueue.ServiceHead.value.enc(relayOrigin(1))
        : hub.MessageQueue.ServiceHead.value.enc(paraOrigin(1)),
    )
    const book = (
      id: number,
      messages: number,
      next: number,
      previous = next,
      count = 1,
    ) => {
      const fields = {
        begin: 4,
        end: 5,
        count,
        message_count: BigInt(messages),
        size: 0n,
      }
      const encoded = isRelay
        ? relayQuery.MessageQueue.BookStateFor.value.enc({
            ...fields,
            ready_neighbours: {
              prev: relayOrigin(previous),
              next: relayOrigin(next),
            },
          })
        : hub.MessageQueue.BookStateFor.value.enc({
            ...fields,
            ready_neighbours: {
              prev: paraOrigin(previous),
              next: paraOrigin(next),
            },
          })
      return f.row(f.key("MessageQueue", "BookStateFor", origin(id)), encoded)
    }
    const page = (id: number, index: number, remaining: number) =>
      f.row(
        f.key("MessageQueue", "Pages", origin(id), index),
        hub.MessageQueue.Pages.value.enc({
          remaining,
          remaining_size: 0,
          first_index: 0,
          first: 0,
          last: 0,
          heap: new Uint8Array(),
        }),
      )
    expect(f.run([f.ready])).toEqual([ok])
    expect(f.run([head])).toMatchSnapshot("head without a ready book")
    const first = book(1, 6, 2, 2, 2)
    const second = book(2, 1, 1)
    const overweight = page(1, 2, 4)
    expect(
      f.run([first, second, page(1, 4, 2), overweight, page(2, 4, 1)]),
    ).toEqual([ok])
    const disconnected = book(3, 0, 3)
    expect(f.run([disconnected])).toMatchSnapshot(
      "reciprocal cycle disconnected from head",
    )
    expect(
      f.run([remove(disconnected), book(2, 1, 1, 2, 0), page(4, 100, 1)]),
    ).toMatchSnapshot(
      "broken reciprocal link, invalid book bounds and missing book",
    )
    expect(
      f.run([second, remove(page(4, 100, 1)), page(1, 2, 3)]),
    ).toMatchSnapshot("remaining overweight messages disagree with book")
    expect(f.run([overweight])).toEqual([ok])
    expect(
      f.run([
        remove(head),
        remove(first),
        remove(second),
        remove(page(1, 4, 2)),
        remove(overweight),
        remove(page(2, 4, 1)),
      ]),
    ).toEqual([ok])
  },
)

test.each([
  [assetHubGenesis, "PolkadotXcm", parachainXcm],
  [relayGenesis, "XcmPallet", relayXcm],
] as const)(
  "XCM checks honor allocator saturation and defer during key migrations on %s",
  async (genesis, pallet, checks) => {
    using f = await fixture(genesis, checks)
    const xcm =
      pallet === "XcmPallet"
        ? (await getTypedCodecs(relay)).query.XcmPallet
        : (await getTypedCodecs(assetHub)).query.PolkadotXcm
    const here = {
      type: "V5",
      value: { parents: 0, interior: { type: "Here", value: undefined } },
    } as const
    const counter = (next: bigint) =>
      f.row(f.key(pallet, "QueryCounter"), xcm.QueryCounter.value.enc(next))
    const queryRow = (id: bigint) =>
      f.row(
        f.key(pallet, "Queries", id),
        xcm.Queries.value.enc({
          type: "VersionNotifier",
          value: { origin: here, is_active: true },
        }),
      )
    const trap = (count: number) =>
      f.row(
        f.key(pallet, "AssetTraps", relayGenesis),
        xcm.AssetTraps.value.enc(count),
      )
    const supported = (version: number) =>
      f.row(
        f.key(pallet, "SupportedVersion", version, here),
        xcm.SupportedVersion.value.enc(4),
      )
    const notifier = f.row(
      f.key(pallet, "VersionNotifiers", 4, here),
      xcm.VersionNotifiers.value.enc(4n),
    )
    const target = f.row(
      f.key(pallet, "VersionNotifyTargets", 4, here),
      xcm.VersionNotifyTargets.value.enc([
        4n,
        { ref_time: 0n, proof_size: 0n },
        4,
      ]),
    )
    const migration = f.row(
      f.key(pallet, "CurrentMigration"),
      xcm.CurrentMigration.value.enc({
        type: "MigrateSupportedVersion",
        value: undefined,
      }),
    )
    const okResults = Array(3).fill(ok)
    const otherChain = genesis === relayGenesis ? assetHubGenesis : relayGenesis
    const foreignRuntime = f.withCodeHash(referenceCodeHash(otherChain))
    expect(f.run([f.ready], foreignRuntime)[2]?.kind).toBe("unsupported")
    expect(
      f.run([
        counter(3n),
        queryRow(3n),
        trap(0),
        supported(4),
        notifier,
        target,
      ]),
    ).toMatchSnapshot("unallocated ID, empty trap and stale version keys")
    expect(f.run([counter(4n), trap(1), migration])[2]).toMatchObject({
      kind: "deferred",
      migrationId: "xcm-version-migration",
    })
    const max = 2n ** 64n - 1n
    expect(
      f.run([
        counter(max),
        queryRow(max),
        remove(supported(4)),
        remove(notifier),
        remove(target),
        supported(5),
        remove(migration),
      ]),
    ).toEqual(okResults)
    expect(
      f.run([remove(queryRow(max)), counter(4n), remove(trap(1))]),
    ).toEqual(okResults)
  },
)

test("XCM aliases and bridge fees enforce the reviewed parachain runtime bounds", async () => {
  using f = await fixture(assetHubGenesis, {
    xcmAuthorizedAliases,
    xcmBridgeFeeFactor,
  })
  const { query } = await getTypedCodecs(assetHub)
  const here = {
    type: "V5",
    value: { parents: 0, interior: { type: "Here", value: undefined } },
  } as const
  const aliases = (count: number) =>
    f.row(
      f.key("PolkadotXcm", "AuthorizedAliases", here),
      query.PolkadotXcm.AuthorizedAliases.value.enc({
        aliasers: Array.from({ length: count }, (_, parents) => ({
          location: { ...here, value: { ...here.value, parents } },
          expiry: undefined,
        })),
        ticket: 0n,
      }),
    )
  const fee = (delivery_fee_factor: bigint) =>
    f.row(
      f.key("ToKusamaXcmRouter", "Bridge"),
      query.ToKusamaXcmRouter.Bridge.value.enc({
        delivery_fee_factor,
        is_congested: false,
      }),
    )
  const minimum = 10n ** 18n
  const okResults = Array(2).fill(ok)
  expect(f.run([f.ready])).toEqual(okResults)
  expect(f.run([aliases(11), fee(minimum - 1n)])).toMatchSnapshot(
    "above the alias bound and below the bridge fee minimum",
  )
  expect(f.run([aliases(10), fee(minimum)])).toEqual(okResults)
})

test.each([
  ["Referenda", assetHubGenesis, referendaIntegrity],
  ["FellowshipReferenda", collectivesGenesis, fellowshipReferendaIntegrity],
  ["AmbassadorReferenda", collectivesGenesis, ambassadorReferendaIntegrity],
] as const)(
  "referenda on %s reconcile retained IDs, queued polls and tracks",
  async (pallet, genesis, check) => {
    using f = await fixture(genesis, { check })
    const { query: hub } = await getTypedCodecs(assetHub)
    const { query: councils } = await getTypedCodecs(collectives)
    const knownTrack = pallet === "Referenda" ? 0 : 1
    const count = (next: number) =>
      f.row(
        f.key(pallet, "ReferendumCount"),
        hub.Referenda.ReferendumCount.value.enc(next),
      )
    const ongoing = (track: number, confirming: number) => {
      const fields = {
        track,
        origin: { type: "system", value: { type: "Root", value: undefined } },
        proposal: { type: "Inline", value: new Uint8Array() },
        enactment: { type: "After", value: 1 },
        submitted: 1,
        submission_deposit: { who: f.address(1), amount: 0n },
        decision_deposit: undefined,
        deciding: { since: 2, confirming },
        in_queue: false,
        alarm: undefined,
      } as const
      const encoded =
        pallet === "Referenda"
          ? hub.Referenda.ReferendumInfoFor.value.enc({
              type: "Ongoing",
              value: { ...fields, tally: { ayes: 0n, nays: 0n, support: 0n } },
            })
          : councils[pallet].ReferendumInfoFor.value.enc({
              type: "Ongoing",
              value: { ...fields, tally: { bare_ayes: 0, ayes: 0, nays: 0 } },
            })
      return f.row(f.key(pallet, "ReferendumInfoFor", 1), encoded)
    }
    const completed = (id: number) => {
      const poll = { type: "Killed", value: 3 } as const
      const encoded =
        pallet === "Referenda"
          ? hub.Referenda.ReferendumInfoFor.value.enc(poll)
          : councils[pallet].ReferendumInfoFor.value.enc(poll)
      return f.row(f.key(pallet, "ReferendumInfoFor", id), encoded)
    }
    const queue = f.row(
      f.key(pallet, "TrackQueue", knownTrack),
      pallet === "Referenda"
        ? hub.Referenda.TrackQueue.value.enc([[0, 0n]])
        : councils[pallet].TrackQueue.value.enc([[0, 0]]),
    )
    const metadata = f.row(
      f.key(pallet, "MetadataOf", 0),
      hub.Referenda.MetadataOf.value.enc(relayGenesis),
    )
    expect(
      f.run([f.ready], f.withCodeHash(f.runtime.genesis))[0],
    ).toMatchObject({ kind: "unsupported" })
    expect(f.run([count(1), ongoing(99, 2), metadata, queue])).toMatchSnapshot(
      "out of range ID, unknown track, invalid deadline and missing referenced poll",
    )
    expect(f.run([count(2), ongoing(knownTrack, 3), completed(0)])).toEqual([
      ok,
    ])
    expect(f.run([remove(completed(0)), completed(2)])[0]).toMatchSnapshot(
      "unchanged count cannot hide a missing ID",
    )
    expect(f.run([completed(0), remove(completed(2))])).toEqual([ok])
  },
)

test.each(runtimes)(
  "proxy and multisig verify runtime ordering and per-owner reserve coverage on $specName",
  async ({ genesis, descriptor }) => {
    using f = await fixture(genesis, proxyAndMultisig)
    const { query } = await getTypedCodecs(descriptor)
    const a = f.address(1)
    const b = f.address(2)
    const c = f.address(3)
    const grant = (
      delegate: string,
      type: "NonTransfer" | "CancelProxy",
      delay = 0,
    ) => ({
      delegate,
      proxy_type: { type, value: undefined },
      delay,
    })
    const proxies = (...grants: ReturnType<typeof grant>[]) =>
      f.row(
        f.key("Proxy", "Proxies", a),
        query.Proxy.Proxies.value.enc([grants, 4n]),
      )
    const announcement = f.row(
      f.key("Proxy", "Announcements", a),
      query.Proxy.Announcements.value.enc([
        [{ real: b, call_hash: relayGenesis, height: 7 }],
        5n,
      ]),
    )
    const multisig = (hash: Hex, approvals: string[]) =>
      f.row(
        f.key("Multisig", "Multisigs", c, hash),
        query.Multisig.Multisigs.value.enc({
          when: { height: 2, index: 1 },
          deposit: 5n,
          depositor: b,
          approvals,
        }),
      )
    const reserve = (id: number, reserved: bigint) =>
      f.account(id, [1, 0, 0, { reserved }])
    const okResults = Array(2).fill(ok)
    expect(f.run([f.ready])).toEqual(okResults)
    expect(
      f.run([
        proxies(
          grant(a, "CancelProxy"),
          grant(b, "CancelProxy"),
          grant(b, "NonTransfer"),
        ),
        announcement,
        reserve(1, 8n),
        multisig(relayGenesis, [c, c, a]),
        multisig(assetHubGenesis, [a, b]),
        reserve(2, 9n),
      ]),
    ).toMatchSnapshot(
      "wrong ordering, missing approvals and combined deposits above reserves",
    )
    expect(
      f.run([
        proxies(
          grant(b, "NonTransfer"),
          grant(b, "NonTransfer", 1),
          grant(b, "CancelProxy"),
        ),
        reserve(1, 9n),
        multisig(relayGenesis, [a, b, c]),
        reserve(2, 10n),
      ]),
    ).toEqual(okResults)
    expect(
      f.run([
        remove(announcement),
        reserve(1, 4n),
        remove(multisig(relayGenesis, [])),
        reserve(2, 5n),
      ]),
    ).toEqual(okResults)
  },
)

test("Aura slots and collator deposits agree with timestamp and balances", async () => {
  using f = await fixture(assetHubGenesis, blockProduction)
  const { query } = await getTypedCodecs(assetHub)
  const duration = new StorageCodecs().constant(
    f.runtime.installed,
    "Aura",
    "SlotDuration",
    (value) => {
      if (typeof value !== "bigint")
        throw new Error("Invalid fixture slot duration")
      return value
    },
  )
  const stamp = (ms: bigint) =>
    f.row(f.key("Timestamp", "Now"), query.Timestamp.Now.value.enc(ms))
  const slot = (value: bigint) =>
    f.row(f.key("Aura", "CurrentSlot"), query.Aura.CurrentSlot.value.enc(value))
  const candidate = f.row(
    f.key("CollatorSelection", "CandidateList"),
    query.CollatorSelection.CandidateList.value.enc([
      { who: f.address(1), deposit: 7n },
    ]),
  )
  const reserve = (reserved: bigint) => f.account(1, [1, 0, 0, { reserved }])
  const okResults = Array(2).fill(ok)
  expect(f.run([f.ready, slot(1n)])).toEqual(okResults)
  expect(
    f.run([stamp(2n * duration + 1n), candidate, reserve(6n)]),
  ).toMatchSnapshot("mismatched slot and reservation")
  expect(f.run([slot(2n), reserve(7n)])).toEqual(okResults)
  expect(f.run([f.account(1, null)])[1]).toMatchSnapshot(
    "candidate account removed",
  )
  expect(f.run([remove(candidate)])).toEqual(okResults)
})

test.each([
  [assetHubGenesis, assetHubV271CodeHash],
  [peopleGenesis, peopleV271CodeHash],
] as const)(
  "parachain Session defers mixed key layouts and then checks both key types on %s",
  async (genesis, codeHash) => {
    using f = await fixture(genesis, {
      parachainSessionKeys,
      queuedValidatorIds: parachainConsensus.queuedValidatorIds,
    })
    const decoded = decAnyMetadata(f.runtime.installed.metadata)
    if (decoded.metadata.tag !== "v14")
      throw new Error("Expected session fixture metadata v14")
    const model = decoded.metadata.value
    const session = model.pallets.find(({ name }) => name === "Session")
    const nextKeys = session?.storage?.items.find(
      ({ name }) => name === "NextKeys",
    )?.type
    const fields =
      nextKeys?.tag === "map"
        ? model.lookup[nextKeys.value.value]?.def
        : undefined
    if (fields?.tag !== "composite" || !fields.value[0])
      throw new Error("Missing session-key fixture fields")
    fields.value.push({ ...fields.value[0], name: "authority_discovery" })
    const upgraded = metadata.enc(decoded)
    const installed = {
      ...f.runtime.installed,
      specVersion: 2007001,
      metadata: upgraded,
      metadataHash: toHex(Blake2256(upgraded)),
      codeHash,
    }
    const runtime = { ...f.runtime, installed, execution: f.runtime.installed }
    const { query } = await getTypedCodecs(assetHub)
    const account = f.address(1)
    const other = f.address(2)
    const aura = fromHex(relayGenesis)
    const discovery = fromHex(assetHubGenesis)
    const owner = (type: string, key: Uint8Array, who = account) =>
      f.row(
        f.key("Session", "KeyOwner", [toHex(Buffer.from(type)), key]),
        query.Session.KeyOwner.value.enc(who),
      )
    const bundle = (raw: Uint8Array) =>
      f.row(f.key("Session", "NextKeys", account), raw)
    const queued = (raw: Uint8Array) =>
      f.row(f.key("Session", "QueuedKeys"), raw)
    const extended = Buffer.concat([aura, discovery])
    const pair = Buffer.concat([AccountId(0).enc(account), extended])
    const upgradedMarker = f.row(
      f.key("System", "LastRuntimeUpgrade"),
      query.System.LastRuntimeUpgrade.value.enc({
        spec_name: installed.specName,
        spec_version: installed.specVersion,
      }),
    )

    expect(
      f.run([
        f.ready,
        bundle(aura),
        owner("aura", aura),
        queued(query.Session.QueuedKeys.value.enc([[account, relayGenesis]])),
      ]),
    ).toEqual([ok, ok])
    expect(f.run([], runtime)).toMatchObject([
      { kind: "deferred" },
      { kind: "deferred" },
    ])
    expect(
      f.run(
        [
          upgradedMarker,
          bundle(extended),
          owner("audi", discovery),
          queued(Buffer.concat([Uint8Array.of(4), pair])),
        ],
        runtime,
      ),
    ).toEqual([ok, ok])
    expect(
      f.run(
        [
          owner("audi", discovery, other),
          queued(Buffer.concat([Uint8Array.of(8), pair, pair])),
        ],
        runtime,
      ),
    ).toMatchObject([{ status: "error" }, { status: "error" }])
  },
)

test.each([
  [relayGenesis, relaySessionKeys],
  [assetHubGenesis, parachainSessionKeys],
] as const)(
  "session key index matches exact key types and bytes on %s",
  async (genesis, check) => {
    using f = await fixture(genesis, { check })
    const { query: r } = await getTypedCodecs(relay)
    const { query: p } = await getTypedCodecs(assetHub)
    const scope = genesis === relayGenesis ? r.Session : p.Session
    const validator = f.address(1)
    const other = f.address(2)
    const beefy = `0x${"22".repeat(33)}` as const
    const bundle = f.row(
      f.key("Session", "NextKeys", validator),
      genesis === relayGenesis
        ? r.Session.NextKeys.value.enc({
            grandpa: relayGenesis,
            babe: relayGenesis,
            para_validator: relayGenesis,
            para_assignment: relayGenesis,
            authority_discovery: relayGenesis,
            beefy,
          })
        : p.Session.NextKeys.value.enc(relayGenesis),
    )
    const owner = (type: string, key: Hex, account = validator) =>
      f.row(
        f.key("Session", "KeyOwner", [
          toHex(Buffer.from(type)),
          Uint8Array.fromHex(key.slice(2)),
        ]),
        scope.KeyOwner.value.enc(account),
      )
    const expected =
      genesis === relayGenesis
        ? [
            ...["gran", "babe", "para", "asgn", "audi"].map((type) =>
              owner(type, relayGenesis),
            ),
            owner("beef", beefy),
          ]
        : [owner("aura", relayGenesis)]
    const wrong = owner(
      genesis === relayGenesis ? "beef" : "aura",
      genesis === relayGenesis ? beefy : relayGenesis,
      other,
    )
    const stale = owner("xxxx", relayGenesis)
    expect(f.run([f.ready, bundle])).toMatchSnapshot("bundle with no owners")
    expect(f.run(expected)).toEqual([ok])
    expect(f.run([wrong, stale])).toMatchSnapshot(
      "wrong validator and unregistered key type",
    )
    expect(f.run([...expected, remove(stale)])).toEqual([ok])
    expect(f.run([remove(bundle), ...expected.map(remove)])).toEqual([ok])
  },
)
