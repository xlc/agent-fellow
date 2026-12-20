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
  assetDetails,
  type FixtureAccount,
  fixture,
  proxyGrant as grant,
  location,
  ok,
  poolReason,
  remove,
  runtimes,
  sessionReason,
  wrappedReason,
} from "./polkadot-fixture.ts"

test("reference runtimes select the expected shared checks", async () => {
  for (const { genesis, specName, descriptor } of runtimes) {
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
      ...parachainMessaging,
      parachainSessionKeys,
      totalIssuance,
      ...(await balanceReasonChecks(descriptor, genesis)),
      ...blockProduction,
      parachainForwardBlockBounds,
      whitelistPreimageRequests,
      preimageIntegrity,
      migrationHealth,
    }
    using f = await fixture(genesis, checks)
    const names = Object.keys(checks)
    const kinds = (outcomes: ReturnType<typeof f.run>) =>
      Object.fromEntries(outcomes.map(({ kind }, i) => [names[i], kind]))
    expect(kinds(f.run([f.ready]))).toMatchSnapshot(specName)
    if (genesis === assetHubGenesis)
      expect(
        kinds(f.run([], { ...f.runtime, genesis: toHex(new Uint8Array(32)) })),
      ).toMatchSnapshot("unrecognized genesis")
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
  f.expectOk([f.ready, f.validators, f.disabled(0)])
  expect(f.run([f.disabled(2, 0)])).toMatchSnapshot(
    "out of bounds and out of order",
  )
  expect(f.run([f.disabled(1, 1)])[1]).toMatchObject({ status: "error" })
  f.expectOk([f.disabled(0, 1)])
})

test("parachain consensus detects inconsistent queued keys, authorities and collators", async () => {
  using f = await fixture(assetHubGenesis, parachainConsensus)
  const { query } = await getTypedCodecs(assetHub)
  const write = f.rows(query)
  const [one, two] = [f.address(1), f.address(2)] as const
  const authority = `0x${"01".repeat(32)}` as const

  const snapshot = (valid: boolean) => [
    f.ready,
    write(
      "Session",
      "QueuedKeys",
      [],
      [
        [one, authority],
        [valid ? two : one, authority],
      ],
    ),
    write("Timestamp", "Now", [], 12_000n),
    write("Aura", "Authorities", [], valid ? [authority] : []),
    write(
      "CollatorSelection",
      "CandidateList",
      [],
      [
        { who: one, deposit: 20n },
        { who: valid ? two : one, deposit: valid ? 20n : 10n },
      ],
    ),
    write(
      "CollatorSelection",
      "Invulnerables",
      [],
      valid ? [one, two] : [two, one],
    ),
  ]
  f.expectOk([f.ready])
  expect(
    f
      .run(snapshot(false))
      .map((outcome) => outcome.kind === "evaluated" && outcome.status),
  ).toEqual(Array(5).fill("error"))
  f.expectOk(snapshot(true))
})

test("forwarding uses current relay validation data and falls back to the saved relay height", async () => {
  const genesis = coretimeGenesis
  using f = await fixture(coretimeGenesis, { parachainForwardBlockBounds })
  const { query } = await getTypedCodecs(coretime)
  const write = f.rows(query)
  const forward = write("AccumulateForward", "LastForwardBlock", [], 7)
  const saved = write("ParachainSystem", "LastRelayChainBlockNumber", [], 6)
  const current = write("ParachainSystem", "ValidationData", [], {
    parent_head: new Uint8Array(),
    relay_parent_number: 7,
    relay_parent_storage_root: genesis,
    max_pov_size: 1,
  })
  f.expectOk([f.ready, saved, forward, current])
  expect(f.run([remove(current)])[0]).toMatchObject({
    kind: "evaluated",
    status: "error",
  })
  f.expectOk([remove(forward)])
})

test.each([
  [assetHubGenesis, assetHub],
  [peopleGenesis, people],
] as const)(
  "balance reasons and backing follow changes to restrictions and accounts on %s",
  async (genesis, descriptor) => {
    const checks = await balanceReasonChecks(descriptor, genesis)
    using f = await fixture(genesis, checks)
    const { query } = await getTypedCodecs(descriptor)
    const write = f.rows(query)
    const account = f.address(1)
    const hold = (...amounts: bigint[]) =>
      write(
        "Balances",
        "Holds",
        [account],
        amounts.map((amount) => ({ id: sessionReason, amount })),
      )
    const lock = (amount: bigint) =>
      write(
        "Balances",
        "Locks",
        [account],
        [
          {
            id: "0x0000000000000000",
            amount,
            reasons: { type: "All", value: undefined },
          },
        ],
      )
    const freeze = (...amounts: bigint[]) =>
      write(
        "Balances",
        "Freezes",
        [account],
        amounts.map((amount) => ({ id: poolReason, amount })),
      )
    const duplicates = [hold(1n, 2n)]
    if (genesis === assetHubGenesis) duplicates.push(freeze(1n, 2n))
    expect(f.run([f.ready, ...duplicates])).toMatchSnapshot(
      "duplicate reasons without backing",
    )
    const { prefixScans } = f.runner.sdk.counters
    f.expectOk(duplicates.map(remove))
    expect(f.runner.sdk.counters.prefixScans).toBe(prefixScans)
    const scenarios = [
      { holds: 8n, locks: 10n, account: null },
      { holds: 8n, locks: 10n, account: { reserved: 8n, frozen: 10n } },
      { holds: 8n, locks: 11n, account: { reserved: 7n, frozen: 10n } },
      { holds: 0n, locks: 0n, account: null },
    ]
    for (const sample of scenarios) {
      const outcomes = f.run([
        sample.holds ? hold(sample.holds) : remove(hold()),
        sample.locks ? lock(sample.locks) : remove(lock(0n)),
        f.account(1, sample.account ? [1, 0, 0, sample.account] : null),
      ])
      const expected: Record<string, boolean> = {
        balanceHoldsCovered: sample.holds > (sample.account?.reserved ?? 0n),
        balanceRestrictionsCovered:
          sample.locks > (sample.account?.frozen ?? 0n),
      }
      expect(outcomes).toMatchObject(
        Object.keys(checks).map((name) =>
          expected[name] ? { kind: "evaluated", status: "error" } : ok,
        ),
      )
    }
    f.run([hold(1n), lock(1n)])
    const { projections } = f.runner.sdk.counters
    f.run([f.account(2, [1, 0, 0, { reserved: 1n, frozen: 1n }])])
    expect(f.runner.sdk.counters.projections).toBe(projections)

    if (genesis === assetHubGenesis) {
      const balance = (frozen: bigint) =>
        f.account(1, [1, 0, 0, { reserved: 1n, frozen }])
      expect(f.run([freeze(2n), balance(1n)])).toMatchSnapshot(
        "freeze exceeds frozen balance",
      )
      f.expectOk([balance(2n)])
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
    const asset = hub ? 1 : location(0)
    const owner = f.address(1)
    const holds = f.key("AssetsHolder", "Holds", asset, owner)
    const total = f.key("AssetsHolder", "BalancesOnHold", asset, owner)
    const account = f.key("Assets", "Account", asset, owner)
    const encodedHolds = (amounts: readonly bigint[]) =>
      hub
        ? hubQuery.AssetsHolder.Holds.value.enc(
            amounts.map((amount) => ({ id: sessionReason, amount })),
          )
        : peopleQuery.AssetsHolder.Holds.value.enc(
            amounts.map((amount) => ({ id: wrappedReason, amount })),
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
    const write = f.rows(query)
    const pool = (right: number, id: number) =>
      write("AssetConversion", "Pools", [[location(0), location(right)]], id)
    const fee = write(
      "AssetConversion",
      "PoolFees",
      [[location(0), location(3)]],
      1,
    )
    const next = (id: number) =>
      write("AssetConversion", "NextPoolAssetId", [], id)
    const lp = (id: number) =>
      write("PoolAssets", "Asset", [id], assetDetails(f.address(id), 1))
    const invalid = pool(0, 8)
    const first = pool(1, 8)
    const second = pool(2, 3)
    f.expectOk([f.ready])
    expect(f.run([invalid, first, second, fee, next(8)])).toMatchSnapshot(
      "duplicate asset, same-asset pair, missing assets, stale fee, and next id",
    )
    f.expectOk([remove(invalid), remove(fee), lp(8), lp(3), next(9)])
    const { projections } = f.runner.sdk.counters
    expect(f.run([next(8)])[0]).toMatchObject({
      kind: "evaluated",
      status: "error",
    })
    expect(f.runner.sdk.counters.projections).toBe(projections)
    f.expectOk([remove(first), next(4)])
    f.expectOk([remove(second), remove(next(4))])
  },
)

test.each([
  [assetHubGenesis, assetHub, assetHubLedgers],
  [peopleGenesis, people, peopleLedgers],
] as const)(
  "asset ledgers reconcile counters, supply and references independently on %s",
  async (genesis, descriptor, checks) => {
    using f = await fixture(genesis, checks)
    const { query } = await getTypedCodecs(descriptor)
    const write = f.rows(query)
    const owner = f.address(1)
    const key: [number] | [ReturnType<typeof location>] =
      genesis === assetHubGenesis ? [1] : [location(0)]
    const balance = 4n
    const held = 2n
    const asset = {
      ...assetDetails(owner, 1),
      supply: balance + held,
      approvals: 1,
    }
    const account = {
      balance,
      status: { type: "Liquid", value: undefined },
      reason: { type: "Sufficient", value: undefined },
    } as const
    const children = [
      write("Assets", "Account", [...key, owner], account),
      write("Assets", "Approvals", [...key, owner, f.address(2)], {
        amount: 1n,
        deposit: 0n,
      }),
      write("Assets", "Metadata", key, {
        deposit: 0n,
        name: new Uint8Array(),
        symbol: new Uint8Array(),
        decimals: 1,
        is_frozen: false,
      }),
      write("Assets", "Reserves", key, []),
      write("AssetsHolder", "BalancesOnHold", [...key, owner], held),
    ]
    const pool = write("PoolAssets", "Account", [1, owner], account)
    const orphans = [f.ready, ...children, pool]
    const repairs = [
      write("PoolAssets", "Asset", [1], {
        ...assetDetails(owner, 1),
        supply: balance,
      }),
    ]
    if (genesis === assetHubGenesis) {
      const hub = f.rows((await getTypedCodecs(assetHub)).query)
      orphans.push(hub("ForeignAssets", "Reserves", [location(0)], []))
      repairs.push(
        hub("ForeignAssets", "Asset", [location(0)], assetDetails(owner)),
      )
    }
    expect(f.run(orphans)).toMatchSnapshot("orphan rows in each ledger")
    const record = (changes: Partial<typeof asset> = {}) =>
      write("Assets", "Asset", key, { ...asset, ...changes })
    f.expectOk([record(), ...repairs])
    for (const invalid of [
      { supply: asset.supply - 1n },
      { accounts: 2 },
      { sufficients: 0 },
      { approvals: 0 },
    ]) {
      expect(f.run([record(invalid)])[0]).toMatchObject({
        kind: "evaluated",
        status: "error",
      })
    }
    f.expectOk([write("Assets", "Asset", key, assetDetails(owner, 0, 0, true))])
    f.expectOk(children.map(remove))
    f.expectOk([write("Assets", "Asset", key, assetDetails(owner))])
  },
)

test.each([
  [assetHubGenesis, assetHub, assetHubScheduler],
  [collectivesGenesis, collectives, collectivesScheduler],
] as const)(
  "scheduler tracks named tasks and live retry slots on %s",
  async (genesis, descriptor, scheduler) => {
    using f = await fixture(genesis, { scheduler })
    const { query } = await getTypedCodecs(descriptor)
    const write = f.rows(query)

    const name = `0x${"5a".repeat(32)}` as const
    const agenda = (maybe_id: typeof name | undefined) =>
      write(
        "Scheduler",
        "Agenda",
        [12],
        [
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
        ],
      )
    const lookup = (slot: number) =>
      write("Scheduler", "Lookup", [name], [12, slot])
    const retry = (slot: number, remaining: number) =>
      write("Scheduler", "Retries", [[12, slot]], {
        total_retries: 2,
        remaining,
        period: 1,
      })
    f.expectOk([f.ready])
    expect(
      f.run([agenda(name), lookup(0), retry(1, 3), retry(0, 1)]),
    ).toMatchSnapshot("stale name and invalid retry rows")
    f.expectOk([lookup(1), retry(1, 2), remove(retry(0, 1))])
    f.expectOk([remove(lookup(1))])
    f.expectOk([agenda(undefined)])
    expect(f.run([remove(agenda(undefined))])[0]).toMatchObject({
      kind: "evaluated",
      status: "error",
    })
    f.expectOk([remove(retry(1, 2))])
  },
)

const abcHash =
  "0xbddd813c634239723171ef3fee98579b94964e3bb1cb3e427262c8c068d52319"

test("preimage verification hashes the decoded bytes and resolves known-length requests", async () => {
  using f = await fixture(relayGenesis, { preimageIntegrity })
  const { query } = await getTypedCodecs(assetHub)
  const write = f.rows(query)
  const { Preimage } = query
  const bytes = (value: string | null, length = 3) =>
    f.row(
      f.key("Preimage", "PreimageFor", [abcHash, length]),
      value === null
        ? null
        : Preimage.PreimageFor.value.enc(new TextEncoder().encode(value)),
    )
  const request = (maybe_len: number | undefined) =>
    write("Preimage", "RequestStatusFor", [abcHash], {
      type: "Requested",
      value: { maybe_len, count: 1, maybe_ticket: undefined },
    })
  f.expectOk([f.ready, request(undefined)])
  expect(f.run([request(3)])).toMatchSnapshot("requested bytes are absent")
  expect(f.run([bytes("xyz"), bytes("abc", 4)])).toMatchSnapshot(
    "wrong content hash and length",
  )
  f.expectOk([bytes("abc"), bytes(null, 4)])
  const before = f.runner.sdk.counters
  f.expectOk([request(undefined)])
  expect(f.runner.sdk.counters.projections - before.projections).toBe(1)
  f.expectOk([bytes(null)])
  expect(f.runner.sdk.counters.prefixScans).toBe(before.prefixScans)
})

test("whitelist checks positive migrated and unmigrated preimage requests", async () => {
  using f = await fixture(assetHubGenesis, { whitelistPreimageRequests })
  const { query } = await getTypedCodecs(assetHub)
  const write = f.rows(query)

  const call = f.row(
    f.key("Whitelist", "WhitelistedCall", abcHash),
    new Uint8Array(),
  )
  const current = (count: number) =>
    write("Preimage", "RequestStatusFor", [abcHash], {
      type: "Requested",
      value: { maybe_len: undefined, count, maybe_ticket: undefined },
    })
  const unmigrated = write("Preimage", "StatusFor", [abcHash], {
    type: "Requested",
    value: { len: undefined, count: 1, deposit: undefined },
  })
  expect(f.run([f.ready, call])).toMatchSnapshot(
    "whitelisted hash with no request",
  )
  f.expectOk([unmigrated])
  f.expectOk([remove(unmigrated), current(1)])
  expect(f.run([current(0)])[0]).toMatchObject({
    kind: "evaluated",
    status: "error",
  })
  f.expectOk([remove(call)])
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
    const here = location(0)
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
    f.expectOk([f.ready])
    expect(
      f.run([counter(8), spend(4, 11), spend(8, 10), approved]),
    ).toMatchSnapshot(
      "unallocated spend ID without a payout window and orphaned approval",
    )
    f.expectOk([counter(9), spend(8, 11), proposal])
    f.expectOk([counter(7), remove(spend(8, 11))])
    expect(f.run([remove(counter(7))])[0]).toMatchObject({
      kind: "evaluated",
      status: "error",
    })
  },
)

test("parachain messaging tracks segment updates and exact page coverage", async () => {
  using f = await fixture(assetHubGenesis, parachainMessaging)
  const { query } = await getTypedCodecs(assetHub)
  const write = f.rows(query)
  const { ParachainSystem } = query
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
  const segment = write(
    "ParachainSystem",
    "UnincludedSegment",
    [],
    [
      { used_bandwidth: useBandwidth(3, 9, 10) },
      { used_bandwidth: useBandwidth(1, 2, 10) },
    ],
  )
  const tracker = (bytes: number, para: number) =>
    write("ParachainSystem", "AggregatedUnincludedSegment", [], {
      used_bandwidth: useBandwidth(4, bytes, para),
      hrmp_watermark: 5,
      consumed_go_ahead_signal: undefined,
    })
  const thresholds = (resume_threshold: number) =>
    write("XcmpQueue", "QueueConfig", [], {
      resume_threshold,
      suspend_threshold: 8,
      drop_threshold: 10,
    })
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
    write("XcmpQueue", "OutboundXcmpStatus", [], channels)
  const page = (recipient: number, index: number) =>
    write(
      "XcmpQueue",
      "OutboundXcmpMessages",
      [recipient, index],
      new Uint8Array([0]),
    )
  f.expectOk([f.ready])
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
  expect(f.run([tracker(11, 10), thresholds(7), channels])[1]).toMatchSnapshot(
    "matching page count with a gap and an out-of-range page",
  )
  f.expectOk([page(10, 8), remove(page(10, 9))])
  f.expectOk([
    status(channel(10, 8, 9)),
    remove(page(10, 7)),
    remove(page(20, 8)),
  ])
  f.expectOk([
    remove(segment),
    remove(tracker(11, 10)),
    remove(status()),
    remove(page(10, 8)),
  ])
})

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
    f.expectOk([f.ready])
    expect(f.run([head])).toMatchSnapshot("head without a ready book")
    const first = book(1, 6, 2, 2, 2)
    const second = book(2, 1, 1)
    const overweight = page(1, 2, 4)
    f.expectOk([first, second, page(1, 4, 2), overweight, page(2, 4, 1)])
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
    f.expectOk([overweight])
    f.expectOk([
      remove(head),
      remove(first),
      remove(second),
      remove(page(1, 4, 2)),
      remove(overweight),
      remove(page(2, 4, 1)),
    ])
  },
)

const here = { type: "V5", value: location(0) } as const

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
    const otherChain = genesis === relayGenesis ? assetHubGenesis : relayGenesis
    const foreignRuntime = { ...f.runtime, genesis: otherChain } as const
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
    f.expectOk([
      counter(max),
      queryRow(max),
      remove(supported(4)),
      remove(notifier),
      remove(target),
      supported(5),
      remove(migration),
    ])
    f.expectOk([remove(queryRow(max)), counter(4n), remove(trap(1))])
  },
)

test("XCM aliases and bridge fees enforce the reviewed parachain runtime bounds", async () => {
  using f = await fixture(assetHubGenesis, {
    xcmAuthorizedAliases,
    xcmBridgeFeeFactor,
  })
  const { query } = await getTypedCodecs(assetHub)
  const write = f.rows(query)

  const aliases = (count: number) =>
    write("PolkadotXcm", "AuthorizedAliases", [here], {
      aliasers: Array.from({ length: count }, (_, parents) => ({
        location: { ...here, value: { ...here.value, parents } },
        expiry: undefined,
      })),
      ticket: 0n,
    })
  const fee = (delivery_fee_factor: bigint) =>
    write("ToKusamaXcmRouter", "Bridge", [], {
      delivery_fee_factor,
      is_congested: false,
    })
  const minimum = 10n ** 18n
  f.expectOk([f.ready])
  expect(f.run([aliases(11), fee(minimum - 1n)])).toMatchSnapshot(
    "above the alias bound and below the bridge fee minimum",
  )
  f.expectOk([aliases(10), fee(minimum)])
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
      f.run([f.ready, count(1), ongoing(99, 2), metadata, queue]),
    ).toMatchSnapshot(
      "out of range ID, unknown track, invalid deadline and missing referenced poll",
    )
    f.expectOk([count(2), ongoing(knownTrack, 3), completed(0)])
    expect(f.run([remove(completed(0)), completed(2)])[0]).toMatchSnapshot(
      "unchanged count cannot hide a missing ID",
    )
    f.expectOk([completed(0), remove(completed(2))])
  },
)

test.each(runtimes)(
  "proxy and multisig verify runtime ordering and per-owner reserve coverage on $specName",
  async ({ genesis, descriptor }) => {
    using f = await fixture(genesis, proxyAndMultisig)
    const { query } = await getTypedCodecs(descriptor)
    const write = f.rows(query)
    const a = f.address(1)
    const b = f.address(2)
    const c = f.address(3)
    const proxies = (...grants: ReturnType<typeof grant>[]) =>
      write("Proxy", "Proxies", [a], [grants, 4n])
    const announcement = write(
      "Proxy",
      "Announcements",
      [a],
      [[{ real: b, call_hash: relayGenesis, height: 7 }], 5n],
    )
    const multisig = (hash: Hex, approvals: string[]) =>
      write("Multisig", "Multisigs", [c, hash], {
        when: { height: 2, index: 1 },
        deposit: 5n,
        depositor: b,
        approvals,
      })
    f.expectOk([f.ready])
    expect(
      f.run([
        proxies(
          grant(a, "CancelProxy"),
          grant(b, "CancelProxy"),
          grant(b, "NonTransfer"),
        ),
        announcement,
        f.reserved(1, 8n),
        multisig(relayGenesis, [c, c, a]),
        multisig(assetHubGenesis, [a, b]),
        f.reserved(2, 9n),
      ]),
    ).toMatchSnapshot(
      "wrong ordering, missing approvals and combined deposits above reserves",
    )
    f.expectOk([
      proxies(
        grant(b, "NonTransfer"),
        grant(b, "NonTransfer", 1),
        grant(b, "CancelProxy"),
      ),
      f.reserved(1, 9n),
      multisig(relayGenesis, [a, b, c]),
      f.reserved(2, 10n),
    ])
    f.expectOk([
      remove(announcement),
      f.reserved(1, 4n),
      remove(multisig(relayGenesis, [])),
      f.reserved(2, 5n),
    ])
  },
)

test("Aura slots and collator deposits agree with timestamp and balances", async () => {
  using f = await fixture(assetHubGenesis, blockProduction)
  const { query } = await getTypedCodecs(assetHub)
  const write = f.rows(query)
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
  const stamp = (ms: bigint) => write("Timestamp", "Now", [], ms)
  const slot = (value: bigint) => write("Aura", "CurrentSlot", [], value)
  const candidate = write(
    "CollatorSelection",
    "CandidateList",
    [],
    [{ who: f.address(1), deposit: 7n }],
  )
  f.expectOk([f.ready, slot(1n)])
  expect(
    f.run([stamp(2n * duration + 1n), candidate, f.reserved(1, 6n)]),
  ).toMatchSnapshot("mismatched slot and reservation")
  f.expectOk([slot(2n), f.reserved(1, 7n)])
  expect(f.run([f.account(1, null)])[1]).toMatchSnapshot(
    "candidate account removed",
  )
  f.expectOk([remove(candidate)])
})

test("parachain Session defers mixed key layouts and then checks both key types", async () => {
  using f = await fixture(assetHubGenesis, {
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
    codeHash: assetHubGenesis,
  } as const
  const runtime = { ...f.runtime, installed, execution: f.runtime.installed }
  const { query } = await getTypedCodecs(assetHub)
  const write = f.rows(query)
  const account = f.address(1)
  const other = f.address(2)
  const aura = fromHex(relayGenesis)
  const discovery = fromHex(assetHubGenesis)
  const owner = (type: string, key: Uint8Array, who = account) =>
    write("Session", "KeyOwner", [[toHex(Buffer.from(type)), key]], who)
  const bundle = (raw: Uint8Array) =>
    f.row(f.key("Session", "NextKeys", account), raw)
  const queued = (raw: Uint8Array) => f.row(f.key("Session", "QueuedKeys"), raw)
  const extended = Buffer.concat([aura, discovery])
  const pair = Buffer.concat([AccountId(0).enc(account), extended])
  const upgradedMarker = write("System", "LastRuntimeUpgrade", [], {
    spec_name: installed.specName,
    spec_version: installed.specVersion,
  })

  const legacyOwner = owner("aura", aura)
  const staleOwner = owner("xxxx", aura)
  expect(f.run([f.ready, bundle(aura)])).toMatchSnapshot(
    "legacy bundle without owners",
  )
  expect(f.run([owner("aura", aura, other), staleOwner])).toMatchSnapshot(
    "wrong legacy owner and unregistered key type",
  )
  f.expectOk([
    legacyOwner,
    remove(staleOwner),
    queued(query.Session.QueuedKeys.value.enc([[account, relayGenesis]])),
  ])
  expect(f.run([], runtime)).toMatchObject([
    { kind: "deferred" },
    { kind: "deferred" },
  ])
  const upgradedRows = [
    bundle(extended),
    owner("audi", discovery),
    queued(Buffer.concat([Uint8Array.of(4), pair])),
  ]
  f.expectOk([upgradedMarker, ...upgradedRows], runtime)
  expect(
    f.run(
      [
        owner("audi", discovery, other),
        queued(Buffer.concat([Uint8Array.of(8), pair, pair])),
      ],
      runtime,
    ),
  ).toMatchObject([{ status: "error" }, { status: "error" }])
  f.expectOk([...upgradedRows, legacyOwner].map(remove), runtime)
})

test("relay Session key index matches exact key types and bytes", async () => {
  using f = await fixture(relayGenesis, { relaySessionKeys })
  const { query } = await getTypedCodecs(relay)
  const write = f.rows(query)

  const validator = f.address(1)
  const other = f.address(2)
  const beefy = `0x${"22".repeat(33)}` as const
  const bundle = write("Session", "NextKeys", [validator], {
    grandpa: relayGenesis,
    babe: relayGenesis,
    para_validator: relayGenesis,
    para_assignment: relayGenesis,
    authority_discovery: relayGenesis,
    beefy,
  })
  const owner = (type: string, key: Hex, account = validator) =>
    write(
      "Session",
      "KeyOwner",
      [[toHex(Buffer.from(type)), Uint8Array.fromHex(key.slice(2))]],
      account,
    )
  const expected = [
    ...["gran", "babe", "para", "asgn", "audi"].map((type) =>
      owner(type, relayGenesis),
    ),
    owner("beef", beefy),
  ]
  const wrong = owner("beef", beefy, other)
  const stale = owner("xxxx", relayGenesis)
  expect(f.run([f.ready, bundle])).toMatchSnapshot("bundle with no owners")
  f.expectOk(expected)
  expect(f.run([wrong, stale])).toMatchSnapshot(
    "wrong validator and unregistered key type",
  )
  f.expectOk([...expected, remove(stale)])
  f.expectOk([remove(bundle), ...expected.map(remove)])
})
