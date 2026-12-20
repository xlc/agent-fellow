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
  type XcmV5Junctions,
} from "../../.papi/descriptors/dist/index.js"
import * as assetAccounting from "../../checks/asset-hub/accounting.ts"
import { aliasAccountMappings } from "../../checks/asset-hub/alias-accounts.ts"
import { assetPrecompileIndexes } from "../../checks/asset-hub/asset-precompiles.ts"
import { assetSufficientAccounts } from "../../checks/asset-hub/asset-sufficient-accounts.ts"
import * as bounties from "../../checks/asset-hub/bounties.ts"
import {
  convictionClassLocks,
  convictionVotingLockCoverage,
  convictionVotingRecords,
  convictionVotingReferendumTracks,
} from "../../checks/asset-hub/conviction-voting.ts"
import {
  delegatedStakingAgentStakeCoverage,
  delegatedStakingHoldCoverage,
  delegatedStakingIntegrity,
} from "../../checks/asset-hub/delegated-staking.ts"
import * as electionChecks from "../../checks/asset-hub/election.ts"
import {
  nftOwnership,
  uniquesOwnership,
} from "../../checks/asset-hub/nft-ownership.ts"
import { nominationPoolsIntegrity } from "../../checks/asset-hub/nomination-pools.ts"
import { psmIntegrity } from "../../checks/asset-hub/psm.ts"
import * as reviveChecks from "../../checks/asset-hub/revive.ts"
import * as staking from "../../checks/asset-hub/staking.ts"
import * as vesting from "../../checks/asset-hub/vesting.ts"
import {
  stakingVoterMembership,
  voterListIntegrity,
} from "../../checks/asset-hub/voter-list.ts"
import { assetHolderChecks } from "../../checks/shared/asset-holder.ts"
import { nativeReserveObligationsCovered } from "../../checks/shared/native-reserves.ts"
import { StorageCodecs } from "../../src/chain/codecs.ts"
import {
  assetHubGenesis,
  relayGenesis,
} from "../../src/chain/polkadot-genesis.ts"
import { toHex } from "../../src/chain/rpc.ts"
import type { Hex, StorageChange } from "../../src/chain/source.ts"
import { convictionVotingLockId } from "../fixtures/asset-hub.ts"
import {
  fixture,
  ok,
  poolReason,
  remove,
  sessionReason,
} from "./polkadot-fixture.ts"

test("Asset Hub accounting checks update their findings from exact and incremental state", async () => {
  const { assetFreezerTotals: _, ...accounting } = assetAccounting
  const { assetHolderAmounts, assetHolderReasons } =
    assetHolderChecks(assetHubGenesis)
  const group = {
    ...accounting,
    assetHolderAmounts,
    assetHolderReasons,
  }
  using f = await fixture(assetHubGenesis, group)
  const { query } = await getTypedCodecs(assetHub)
  const account = f.address(1)
  const holderRows = (valid: boolean) => [
    { id: sessionReason, amount: valid ? 1n : 0n },
    ...(valid ? [] : [{ id: sessionReason, amount: 2n }]),
  ]
  const freezerRows = (valid: boolean) =>
    Array(valid ? 1 : 2).fill({ id: poolReason, amount: 2n })
  const steps = (valid: boolean) => [
    f.row(
      f.key("Indices", "Accounts", 1),
      query.Indices.Accounts.value.enc([account, valid ? 0n : 1n, true]),
    ),
    f.row(
      f.key("Vesting", "Vesting", account),
      query.Vesting.Vesting.value.enc([
        { locked: 100n, per_block: valid ? 2n : 0n, starting_block: 1 },
      ]),
    ),
    f.row(
      f.key("Staking", "Ledger", account),
      query.Staking.Ledger.value.enc({
        stash: account,
        total: valid ? 100n : 99n,
        active: 80n,
        unlocking: [{ value: 20n, era: 2 }],
      }),
    ),
    f.row(
      f.key("Staking", "ActiveEra"),
      query.Staking.ActiveEra.value.enc({ index: 3, start: undefined }),
    ),
    f.row(
      f.key("Staking", "CurrentEra"),
      query.Staking.CurrentEra.value.enc(valid ? 3 : 2),
    ),
    f.row(
      f.key("DelegatedStaking", "Agents", account),
      query.DelegatedStaking.Agents.value.enc({
        payee: account,
        total_delegated: 100n,
        pending_slash: valid ? 100n : 101n,
        unclaimed_withdrawals: valid ? 100n : 101n,
      }),
    ),
    f.row(
      f.key("Dap", "LastIssuanceTimestamp"),
      query.Dap.LastIssuanceTimestamp.value.enc(100n),
    ),
    f.row(
      f.key("Timestamp", "Now"),
      query.Timestamp.Now.value.enc(valid ? 100n : 99n),
    ),
    f.row(
      f.key("Dap", "BudgetAllocation"),
      query.Dap.BudgetAllocation.value.enc([
        [new Uint8Array([1]), valid ? 1_000_000_000 : 999_999_999],
      ]),
    ),
    f.row(
      f.key("StakingRcClient", "IncompleteSessionReport"),
      query.StakingRcClient.IncompleteSessionReport.value.enc({
        end_index: 1,
        validator_points: [],
        activation_timestamp: undefined,
        leftover: valid,
      }),
    ),
    f.row(
      f.key("AssetsHolder", "Holds", 1, account),
      query.AssetsHolder.Holds.value.enc(holderRows(valid)),
    ),
    f.row(
      f.key("AssetsFreezer", "Freezes", 1, account),
      query.AssetsFreezer.Freezes.value.enc(freezerRows(valid)),
    ),
  ]
  const count = Object.keys(group).length
  expect(f.run([f.ready])).toEqual(Array(count).fill(ok))
  const invalid = f.run(steps(false))
  expect(
    invalid.filter(
      (outcome) => outcome.kind === "evaluated" && outcome.status === "error",
    ),
  ).toHaveLength(count)
  const scans = f.runner.sdk.counters.prefixScans
  expect(f.run(steps(true))).toEqual(Array(count).fill(ok))
  expect(f.runner.sdk.counters.prefixScans).toBe(scans)
})

test("Asset Hub freezer totals equal the maximum and clear with their records", async () => {
  const { assetFreezerTotals } = assetAccounting
  using f = await fixture(assetHubGenesis, { assetFreezerTotals })
  const { query } = await getTypedCodecs(assetHub)
  const account = f.address(1)
  const freezes = f.key("AssetsFreezer", "Freezes", 1, account)
  const total = f.key("AssetsFreezer", "FrozenBalances", 1, account)
  for (const [records, stored] of [
    [[2n, 5n], 7n],
    [[2n, 5n], 5n],
    [[0n], 0n],
    [[], 0n],
    [[], null],
    [null, 2n],
    [null, null],
  ] as const) {
    const rows = [
      f.ready,
      f.row(
        freezes,
        records === null
          ? null
          : query.AssetsFreezer.Freezes.value.enc(
              records.map((amount) => ({ id: poolReason, amount })),
            ),
      ),
      f.row(
        total,
        stored === null
          ? null
          : query.AssetsFreezer.FrozenBalances.value.enc(stored),
      ),
    ]
    const expected = records?.length
      ? BigInt(Math.max(...records.map(Number)))
      : null
    const [outcome] = f.run(rows)
    expect(
      outcome?.kind === "evaluated" ? outcome.status : outcome?.kind,
    ).toEqual(expected === stored ? "ok" : "error")
  }
})

test.each([
  {
    pallet: "Nfts",
    collection: "Collection",
    item: "Item",
    index: "CollectionAccount",
    check: nftOwnership,
  },
  {
    pallet: "Uniques",
    collection: "Class",
    item: "Asset",
    index: "ClassAccount",
    check: uniquesOwnership,
  },
] as const)(
  "NFT ownership follows collection, item, and index changes in $pallet",
  async (layout) => {
    using f = await fixture(assetHubGenesis, { ownership: layout.check })
    const { query } = await getTypedCodecs(assetHub)
    const first = f.address(1)
    const second = f.address(2)
    const row = (entry: string, value: Uint8Array | null, ...args: unknown[]) =>
      f.row(f.key(layout.pallet, entry, ...args), value)
    const collection = (items: number) =>
      row(
        layout.collection,
        layout.pallet === "Nfts"
          ? query.Nfts.Collection.value.enc({
              owner: first,
              owner_deposit: 0n,
              items,
              item_configs: 0,
              item_metadatas: 0,
              attributes: 0,
            })
          : query.Uniques.Class.value.enc({
              owner: first,
              issuer: first,
              admin: first,
              freezer: first,
              total_deposit: 0n,
              free_holding: false,
              items,
              item_metadatas: 0,
              attributes: 0,
              is_frozen: false,
            }),
        1,
      )
    const item = (owner: string) =>
      row(
        layout.item,
        layout.pallet === "Nfts"
          ? query.Nfts.Item.value.enc({
              owner,
              approvals: [],
              deposit: { account: first, amount: 0n },
            })
          : query.Uniques.Asset.value.enc({
              owner,
              approved: undefined,
              is_frozen: false,
              deposit: 0n,
            }),
        1,
        3,
      )
    const itemIndex = (owner: string, present: boolean) =>
      row("Account", present ? new Uint8Array() : null, owner, 1, 3)
    const collectionIndex = (owner: string, present: boolean) =>
      row(layout.index, present ? new Uint8Array() : null, owner, 1)
    const nftDetails =
      layout.pallet === "Nfts"
        ? [
            row(
              "CollectionMetadataOf",
              query.Nfts.CollectionMetadataOf.value.enc({
                deposit: 0n,
                data: new Uint8Array(),
              }),
              1,
            ),
            row(
              "CollectionConfigOf",
              query.Nfts.CollectionConfigOf.value.enc({
                settings: 0n,
                max_supply: undefined,
                mint_settings: {
                  mint_type: { type: "Issuer", value: undefined },
                  price: undefined,
                  start_block: undefined,
                  end_block: undefined,
                  default_item_settings: 0n,
                },
              }),
              1,
            ),
          ]
        : []
    expect(f.run([f.ready, item(first), ...nftDetails])).toMatchSnapshot(
      "item without a collection or ownership index",
    )
    expect(
      f.run([
        collection(0),
        collectionIndex(second, true),
        itemIndex(second, true),
      ]),
    ).toMatchSnapshot("wrong counters and owners")
    expect(
      f.run([
        collection(1),
        collectionIndex(second, false),
        collectionIndex(first, true),
        item(second),
      ]),
    ).toEqual([ok])
    expect(
      f.run([
        row(layout.item, null, 1, 3),
        itemIndex(second, false),
        collection(0),
      ]),
    ).toEqual([ok])
  },
)

test("asset precompile indexes retain bidirectional matches below the allocator", async () => {
  using f = await fixture(assetHubGenesis, { assetPrecompileIndexes })
  const { query } = await getTypedCodecs(assetHub)
  const { AssetsPrecompiles } = query
  const asset = (parents: number) => ({
    parents,
    interior: { type: "Here", value: undefined } as const,
  })
  const forward = (index: number, parents: number | null) =>
    f.row(
      f.key("AssetsPrecompiles", "AssetIndexToForeignAssetId", index),
      parents === null
        ? null
        : AssetsPrecompiles.AssetIndexToForeignAssetId.value.enc(
            asset(parents),
          ),
    )
  const reverse = (parents: number, index: number | null) =>
    f.row(
      f.key("AssetsPrecompiles", "ForeignAssetIdToAssetIndex", asset(parents)),
      index === null
        ? null
        : AssetsPrecompiles.ForeignAssetIdToAssetIndex.value.enc(index),
    )
  const next = (index: number | null) =>
    f.row(
      f.key("AssetsPrecompiles", "NextAssetIndex"),
      index === null ? null : AssetsPrecompiles.NextAssetIndex.value.enc(index),
    )
  expect(f.run([f.ready])).toEqual([ok])
  expect(f.run([forward(0, 0), reverse(1, 0)])).toMatchSnapshot(
    "mismatched indexes with a missing allocator",
  )
  expect(f.run([reverse(1, null), reverse(0, 0), next(1)])).toEqual([ok])
  expect(f.run([forward(4, 1), reverse(1, 4), next(5)])).toEqual([ok])
  const { projections } = f.runner.sdk.counters
  expect(f.run([next(4)])[0]).toMatchObject({
    kind: "evaluated",
    status: "error",
  })
  expect(f.runner.sdk.counters.projections).toBe(projections)
  expect(f.run([forward(4, null), reverse(1, null), next(1)])).toEqual([ok])
  expect(f.run([forward(0, null), reverse(0, null), next(null)])).toEqual([ok])
})

test("vesting joins schedules to locks at the relay clock across an upgrade", async () => {
  using f = await fixture(assetHubGenesis, vesting)
  const { query } = await getTypedCodecs(assetHub)
  const account = f.address(1)
  const key = f.key("Vesting", "Vesting", account)
  const max = (1n << 128n) - 1n
  const schedule = { locked: 12n, per_block: 2n, starting_block: 10 }
  const schedules = (records: (typeof schedule)[]) =>
    f.row(key, query.Vesting.Vesting.value.enc(records))
  const lock = (amount: bigint) =>
    f.row(
      f.key("Balances", "Locks", account),
      query.Balances.Locks.value.enc([
        {
          id: "0x76657374696e6720",
          amount,
          reasons: { type: "All", value: undefined },
        },
      ]),
    )
  const lastRelay = (height: number) =>
    f.row(
      f.key("ParachainSystem", "LastRelayChainBlockNumber"),
      query.ParachainSystem.LastRelayChainBlockNumber.value.enc(height),
    )
  const validation = (height: number) =>
    f.row(
      f.key("ParachainSystem", "ValidationData"),
      query.ParachainSystem.ValidationData.value.enc({
        parent_head: new Uint8Array(),
        relay_parent_number: height,
        relay_parent_storage_root: assetHubGenesis,
        max_pov_size: 0,
      }),
    )
  const upgraded = {
    ...f.runtime,
    installed: {
      ...f.runtime.installed,
      codeHash: assetHubGenesis,
      specVersion: f.runtime.installed.specVersion + 1,
    },
    execution: f.runtime.installed,
  } as const
  const upgradedMarker = f.row(
    f.key("System", "LastRuntimeUpgrade"),
    query.System.LastRuntimeUpgrade.value.enc({
      spec_name: upgraded.installed.specName,
      spec_version: upgraded.installed.specVersion,
    }),
  )
  const statuses = (
    rows: StorageChange[],
    at: Parameters<typeof f.run>[1] = upgraded,
  ) =>
    f
      .run(rows, at)
      .map((outcome) =>
        outcome.kind === "evaluated" ? outcome.status : outcome.kind,
      )
  expect(
    statuses(
      [f.ready, schedules([schedule]), lastRelay(9), lock(11n)],
      f.runtime,
    ),
  ).toEqual(["error", "ok"])
  expect(statuses([])).toEqual(["deferred", "deferred"])
  expect(statuses([upgradedMarker])).toEqual(["error", "ok"])
  expect(statuses([lock(12n)])).toEqual(["ok", "ok"])
  expect(statuses([validation(13), lock(6n)])).toEqual(["ok", "ok"])
  expect(statuses([lastRelay(16), validation(12)])).toEqual(["error", "ok"])
  expect(statuses([remove(validation(12)), lock(0n)])).toEqual(["ok", "ok"])
  expect(
    statuses([
      schedules([
        { locked: max, per_block: 0n, starting_block: 10 },
        { locked: max, per_block: 1n, starting_block: 10 },
      ]),
      lock(max),
    ]),
  ).toEqual(["ok", "ok"])
  expect(
    statuses([schedules(Array.from({ length: 29 }, () => schedule))]),
  ).toEqual(["ok", "error"])
  expect(statuses([f.row(key, null)])).toEqual(["ok", "ok"])
})

test("conviction voting checks reject misordered votes, self-delegation and repeated locks", async () => {
  using f = await fixture(assetHubGenesis, {
    convictionClassLocks,
    convictionVotingRecords,
  })
  const {
    query: { ConvictionVoting },
  } = await getTypedCodecs(assetHub)
  const first = f.address(1)
  const second = f.address(2)
  const current = {
    delegations: { votes: 0n, capital: 0n },
    prior: [0, 0n] as [number, bigint],
  }
  const voting = (
    account: string,
    vote: Parameters<typeof ConvictionVoting.VotingFor.value.enc>[0],
  ) =>
    f.row(
      f.key("ConvictionVoting", "VotingFor", account, 1),
      ConvictionVoting.VotingFor.value.enc(vote),
    )
  const casting = (indices: number[]) =>
    voting(first, {
      type: "Casting",
      value: {
        ...current,
        votes: indices.map((index) => [
          index,
          { type: "Standard", value: { vote: 128, balance: 1n } },
        ]),
      },
    })
  const delegating = (target: string) =>
    voting(second, {
      type: "Delegating",
      value: {
        ...current,
        target,
        balance: 1n,
        conviction: { type: "None", value: undefined },
      },
    })
  const locks = (classes: number[]) =>
    f.row(
      f.key("ConvictionVoting", "ClassLocksFor", first),
      ConvictionVoting.ClassLocksFor.value.enc(classes.map((id) => [id, 1n])),
    )
  const okResults = Array(2).fill(ok)
  expect(f.run([f.ready])).toEqual(okResults)
  expect(
    f.run([casting([8, 8, 7]), delegating(second), locks([1, 1])]),
  ).toMatchSnapshot(
    "duplicate and unordered votes, self-delegation, and duplicate classes",
  )
  expect(f.run([casting([7, 8]), delegating(first), locks([1, 2])])).toEqual(
    okResults,
  )
  expect(
    f.run([remove(casting([])), remove(delegating(first)), remove(locks([]))]),
  ).toEqual(okResults)
})

test("conviction class lock maximum follows both storage maps", async () => {
  using f = await fixture(assetHubGenesis, { convictionVotingLockCoverage })
  const { query } = await getTypedCodecs(assetHub)
  const account = f.address(1)
  const lock = (id: `0x${string}`, amount: bigint) => ({
    id,
    amount,
    reasons: { type: "All" as const, value: undefined },
  })
  const native = (...amounts: bigint[]) =>
    f.row(
      f.key("Balances", "Locks", account),
      query.Balances.Locks.value.enc([
        lock("0x76657374696e6720", 60n),
        ...amounts.map((amount) => lock(convictionVotingLockId, amount)),
      ]),
    )
  const classes = (...amounts: bigint[]) =>
    f.row(
      f.key("ConvictionVoting", "ClassLocksFor", account),
      query.ConvictionVoting.ClassLocksFor.value.enc(
        amounts.map((amount, index) => [index + 1, amount]),
      ),
    )
  const steps = [
    [[10n, 30n], [30n]],
    [undefined, [10n]],
    [[10n], undefined],
    [undefined, [10n, 10n]],
    [null, [10n]],
    [[2n], null],
    [[0n], []],
    [[30n], [30n]],
    [null, []],
  ] as const
  let classAmounts: readonly bigint[] = []
  let nativeAmounts: readonly bigint[] = []
  expect(f.run([f.ready])).toEqual([ok])
  const scans = f.runner.sdk.counters.prefixScans
  for (const [classChange, nativeChange] of steps) {
    const rows = []
    if (classChange !== undefined) {
      classAmounts = classChange ?? []
      rows.push(
        classChange === null ? remove(classes()) : classes(...classChange),
      )
    }
    if (nativeChange !== undefined) {
      nativeAmounts = nativeChange ?? []
      rows.push(
        nativeChange === null ? remove(native()) : native(...nativeChange),
      )
    }
    const maximum =
      classAmounts.toSorted((a, b) => (a === b ? 0 : a > b ? -1 : 1))[0] ?? 0n
    const [outcome] = f.run(rows)
    if ((nativeAmounts[0] ?? 0n) === maximum && nativeAmounts.length <= 1) {
      expect(outcome).toEqual(ok)
    } else {
      expect(outcome).toMatchObject({
        kind: "evaluated",
        status: "error",
        details: {
          count: 1,
          truncated: false,
          accounts: [
            {
              account,
              expected: String(maximum),
              recorded: nativeAmounts.map(String),
            },
          ],
        },
      })
    }
  }
  expect(f.runner.sdk.counters.prefixScans).toBe(scans)
})

test("conviction votes reference the track of retained ongoing referenda", async () => {
  using f = await fixture(assetHubGenesis, { convictionVotingReferendumTracks })
  const { query } = await getTypedCodecs(assetHub)
  const account = f.address(1)
  const casting = (klass: number, ...indexes: number[]) =>
    f.row(
      f.key("ConvictionVoting", "VotingFor", account, klass),
      query.ConvictionVoting.VotingFor.value.enc({
        type: "Casting",
        value: {
          votes: indexes.map((index) => [
            index,
            { type: "Standard", value: { vote: 128, balance: 1n } },
          ]),
          delegations: { votes: 0n, capital: 0n },
          prior: [0, 0n],
        },
      }),
    )
  const poll = (index: number, track: number) =>
    f.row(
      f.key("Referenda", "ReferendumInfoFor", index),
      query.Referenda.ReferendumInfoFor.value.enc({
        type: "Ongoing",
        value: {
          track,
          origin: { type: "system", value: { type: "Root", value: undefined } },
          proposal: { type: "Inline", value: new Uint8Array() },
          enactment: { type: "After", value: 1 },
          submitted: 1,
          submission_deposit: { who: account, amount: 0n },
          tally: { ayes: 0n, nays: 0n, support: 0n },
          in_queue: false,
        },
      }),
    )
  const killed = (index: number) =>
    f.row(
      f.key("Referenda", "ReferendumInfoFor", index),
      query.Referenda.ReferendumInfoFor.value.enc({ type: "Killed", value: 7 }),
    )
  expect(f.run([f.ready, casting(5, 7, 8, 9), poll(7, 5), killed(8)])).toEqual([
    ok,
  ])
  const scans = f.runner.sdk.counters.prefixScans
  expect(f.run([poll(7, 6)])).toMatchObject([
    {
      status: "error",
      details: {
        count: 1,
        accounts: [
          { account, votingClass: 5, referenda: [{ index: 7, track: 6 }] },
        ],
      },
    },
  ])
  expect(f.run([killed(7)])).toEqual([ok])
  expect(f.run([poll(9, 1), casting(5, 7, 8, 9)])).toMatchObject([
    {
      status: "error",
      details: {
        accounts: [
          { account, votingClass: 5, referenda: [{ index: 9, track: 1 }] },
        ],
      },
    },
  ])
  expect(f.run([casting(5, 7, 8)])).toEqual([ok])
  expect(f.runner.sdk.counters.prefixScans).toBe(scans)
})

test("Asset Hub bounty checks reconcile payouts, parents, approvals and allocations", async () => {
  using f = await fixture(assetHubGenesis, bounties)
  const { query } = await getTypedCodecs(assetHub)
  const { Bounties, ChildBounties, MultiAssetBounties } = query
  const codecs = new StorageCodecs()
  const childLimit = codecs.u32Constant(
    f.runtime.installed,
    "ChildBounties",
    "MaxActiveChildBountyCount",
  )
  const multiChildLimit = codecs.u32Constant(
    f.runtime.installed,
    "MultiAssetBounties",
    "MaxActiveChildBountyCount",
  )
  const curator = f.address(1)
  const next = (id: number, pallet: "Bounties" | "MultiAssetBounties") =>
    f.row(f.key(pallet, "BountyCount"), query[pallet].BountyCount.value.enc(id))
  const bounty = (fee: bigint) =>
    f.row(
      f.key("Bounties", "Bounties", 1),
      Bounties.Bounties.value.enc({
        proposer: curator,
        value: 20n,
        fee,
        curator_deposit: 0n,
        bond: 0n,
        status: { type: "Active", value: { curator, update_due: 0 } },
      }),
    )
  const description = (id: number) =>
    f.row(
      f.key("Bounties", "BountyDescriptions", id),
      Bounties.BountyDescriptions.value.enc(new Uint8Array()),
    )
  const approvals = (id: number) =>
    f.row(
      f.key("Bounties", "BountyApprovals"),
      Bounties.BountyApprovals.value.enc([id]),
    )
  const child = (id: number, fee = 0n) =>
    f.row(
      f.key("ChildBounties", "ChildBounties", 1, id),
      ChildBounties.ChildBounties.value.enc({
        parent_bounty: 1,
        value: 5n,
        fee,
        curator_deposit: 0n,
        status: { type: "Active", value: { curator } },
      }),
    )
  const childCount = (count: number, parent = 1) =>
    f.row(
      f.key("ChildBounties", "ParentChildBounties", parent),
      ChildBounties.ParentChildBounties.value.enc(count),
    )
  const here = {
    parents: 0,
    interior: { type: "Here", value: undefined },
  } as const
  const multi = f.row(
    f.key("MultiAssetBounties", "Bounties", 1),
    MultiAssetBounties.Bounties.value.enc({
      asset_kind: { type: "V5", value: { location: here, asset_id: here } },
      status: { type: "CuratorUnassigned", value: undefined },
      value: 30n,
      metadata: relayGenesis,
    }),
  )
  const multiChild = f.row(
    f.key("MultiAssetBounties", "ChildBounties", 1, 2),
    MultiAssetBounties.ChildBounties.value.enc({
      parent_bounty: 1,
      value: 2n,
      metadata: relayGenesis,
      status: { type: "CuratorUnassigned", value: undefined },
    }),
  )
  const multiCount = (count: number) =>
    f.row(
      f.key("MultiAssetBounties", "ChildBountiesPerParent", 1),
      MultiAssetBounties.ChildBountiesPerParent.value.enc(count),
    )
  const multiAmount = (amount: bigint) =>
    f.row(
      f.key("MultiAssetBounties", "ChildBountiesValuePerParent", 1),
      MultiAssetBounties.ChildBountiesValuePerParent.value.enc(amount),
    )
  const okResults = Array(3).fill(ok)
  expect(f.run([f.ready])).toEqual(okResults)
  expect(
    f.run([
      bounty(20n),
      next(1, "Bounties"),
      description(2),
      approvals(2),
      child(1, 5n),
      childCount(2),
      multiChild,
      multiCount(multiChildLimit + 1),
      multiAmount(31n),
    ]),
  ).toMatchSnapshot("bounty fees, missing references and invalid child totals")
  expect(
    f.run([
      bounty(19n),
      next(2, "Bounties"),
      description(1),
      remove(description(2)),
      approvals(1),
      child(1, 4n),
      childCount(1),
      multi,
      next(2, "MultiAssetBounties"),
      multiCount(1),
      multiAmount(30n),
    ]),
  ).toEqual(okResults)
  expect(f.run([remove(childCount(1)), childCount(1, 2)])).toMatchSnapshot(
    "equal overall counts with two wrong parent counters",
  )
  expect(f.run([childCount(1), childCount(0, 2)])).toEqual(okResults)
  expect(
    f.run([
      ...Array.from({ length: childLimit }, (_, i) => child(i + 2)),
      childCount(childLimit + 1),
      next(1, "MultiAssetBounties"),
    ]),
  ).toMatchSnapshot(
    "matched child count above bound and unallocated multi-asset ID",
  )
  expect(
    f.run([
      remove(child(childLimit + 1)),
      childCount(childLimit),
      next(2, "MultiAssetBounties"),
    ]),
  ).toEqual(okResults)
})

test("Asset Hub staking checks resolve bonds, native holds, registry counters and DAP keys", async () => {
  using f = await fixture(assetHubGenesis, staking)
  const { query } = await getTypedCodecs(assetHub)
  const { Staking, Balances, Dap } = query
  const stash = f.address(1)
  const controller = f.address(2)
  const bond = f.row(
    f.key("Staking", "Bonded", stash),
    Staking.Bonded.value.enc(controller),
  )
  const ledger = (ledgerStash: string, total: bigint) =>
    f.row(
      f.key("Staking", "Ledger", controller),
      Staking.Ledger.value.enc({
        stash: ledgerStash,
        total,
        active: total,
        unlocking: [],
      }),
    )
  const payee = (account: string) =>
    f.row(
      f.key("Staking", "Payee", account),
      Staking.Payee.value.enc({ type: "Staked", value: undefined }),
    )
  const hold = (account: string, ...amounts: bigint[]) =>
    f.row(
      f.key("Balances", "Holds", account),
      Balances.Holds.value.enc(
        amounts.map((amount) => ({
          id: { type: "Staking", value: { type: "Staking", value: undefined } },
          amount,
        })),
      ),
    )
  const legacyLock = (amount: bigint) =>
    f.row(
      f.key("Balances", "Locks", stash),
      Balances.Locks.value.enc([
        {
          id: "0x7374616b696e6720",
          amount,
          reasons: { type: "All", value: undefined },
        },
        {
          id: "0x76657374696e6720",
          amount: 50n,
          reasons: { type: "All", value: undefined },
        },
      ]),
    )
  const virtual = f.row(
    f.key("Staking", "VirtualStakers", stash),
    Staking.VirtualStakers.value.enc(null),
  )
  const validator = f.row(
    f.key("Staking", "Validators", stash),
    Staking.Validators.value.enc({ commission: 0, blocked: false }),
  )
  const nominator = f.row(
    f.key("Staking", "Nominators", controller),
    Staking.Nominators.value.enc({
      targets: [stash],
      submitted_in: 1,
      suppressed: false,
    }),
  )
  const counter = (
    name:
      | "CounterForValidators"
      | "CounterForNominators"
      | "CounterForVirtualStakers",
    value: number,
  ) => f.row(f.key("Staking", name), Staking[name].value.enc(value))
  const allocation = (recipient: string) =>
    f.row(
      f.key("Dap", "BudgetAllocation"),
      Dap.BudgetAllocation.value.enc([[Buffer.from(recipient), 1_000_000_000]]),
    )
  const okResults = Array(3).fill(ok)
  expect(f.run([f.ready])).toEqual(okResults)
  expect(
    f.run([
      bond,
      ledger(controller, 12n),
      payee(controller),
      validator,
      nominator,
      allocation("unknown"),
    ]),
  ).toMatchSnapshot("mismatched ledger, payee, counters and budget recipient")
  expect(
    f.run([
      ledger(stash, 12n),
      payee(stash),
      remove(payee(controller)),
      hold(stash, 12n),
      counter("CounterForValidators", 1),
      counter("CounterForNominators", 1),
      allocation("validator_incentive"),
    ]),
  ).toEqual(okResults)
  expect(f.run([hold(stash, 5n, 7n)])[1]).toMatchSnapshot(
    "duplicate hold rows cannot make up a shortfall",
  )
  expect(f.run([hold(stash, 13n)])[1]).toMatchSnapshot(
    "hold above the ledger total",
  )
  expect(f.run([legacyLock(12n), remove(hold(stash, 13n))])).toEqual(okResults)
  expect(f.run([hold(stash, 5n)])).toEqual(okResults)
  expect(f.run([legacyLock(5n)])[1]).toMatchSnapshot(
    "hold and legacy lock each fall short of the ledger total",
  )
  expect(f.run([hold(stash, 12n)])).toEqual(okResults)
  expect(
    f.run([
      virtual,
      counter("CounterForVirtualStakers", 1),
      hold(controller, 1n),
    ])[1],
  ).toMatchSnapshot("positive holds on a virtual stash and an unbonded account")
  expect(
    f.run([
      remove(hold(stash, 12n)),
      remove(hold(controller, 1n)),
      remove(legacyLock(5n)),
    ]),
  ).toEqual(okResults)
  expect(
    f.run([
      remove(virtual),
      counter("CounterForVirtualStakers", 0),
      hold(stash, 12n),
    ]),
  ).toEqual(okResults)
  const removedBond = f.run([
    remove(bond),
    remove(ledger(stash, 12n)),
    remove(payee(stash)),
  ])[1]
  expect(removedBond).toMatchSnapshot(
    "removing a bond orphans its unchanged hold",
  )
  expect(f.run([bond, ledger(stash, 12n), payee(stash)])).toEqual(okResults)
  // Moving a hold can orphan it even when the number of holds stays constant.
  expect(
    f.run([
      legacyLock(12n),
      remove(hold(stash, 12n)),
      hold(controller, 12n),
    ])[1],
  ).toEqual(removedBond)
})

test("Delegated Staking reconciles each agent's assigned delegations", async () => {
  using f = await fixture(assetHubGenesis, { delegatedStakingIntegrity })
  const { query } = await getTypedCodecs(assetHub)
  const { Agents, Delegators } = query.DelegatedStaking
  const agent = (who: number, total_delegated: bigint) =>
    f.row(
      f.key("DelegatedStaking", "Agents", f.address(who)),
      Agents.value.enc({
        payee: f.address(who),
        total_delegated,
        unclaimed_withdrawals: 0n,
        pending_slash: 0n,
      }),
    )
  const delegated = (who: number, to: number, amount: bigint) =>
    f.row(
      f.key("DelegatedStaking", "Delegators", f.address(who)),
      Delegators.value.enc({ agent: f.address(to), amount }),
    )
  expect(
    f.run([f.ready, agent(1, 6n), delegated(2, 1, 2n), delegated(3, 1, 4n)]),
  ).toEqual([ok])
  expect(
    f.run([agent(2, 0n), delegated(2, 1, 0n), delegated(3, 4, 4n)]),
  ).toMatchSnapshot(
    "overlapping role, zero delegation, missing agent and incorrect agent total",
  )
  expect(
    f.run([
      remove(agent(2, 0n)),
      remove(delegated(2, 1, 0n)),
      agent(1, 0n),
      agent(4, 4n),
    ]),
  ).toEqual([ok])
  expect(f.run([delegated(3, 4, 3n), agent(4, 3n)])).toEqual([ok])
  expect(f.run([remove(delegated(3, 4, 3n)), remove(agent(4, 3n))])).toEqual([
    ok,
  ])
})

test("delegation holds follow each delegator and ignore unrelated hold reasons", async () => {
  using f = await fixture(assetHubGenesis, { delegatedStakingHoldCoverage })
  const { query } = await getTypedCodecs(assetHub)
  const proxy = f.address(1)
  const member = f.address(2)
  const agent = f.address(3)
  const delegationReason = {
    type: "DelegatedStaking",
    value: { type: "StakingDelegation", value: undefined },
  } as const
  const delegated = (account: string, amount: bigint) =>
    f.row(
      f.key("DelegatedStaking", "Delegators", account),
      query.DelegatedStaking.Delegators.value.enc({ agent, amount }),
    )
  const native = (account: string, ...amounts: bigint[]) =>
    f.row(
      f.key("Balances", "Holds", account),
      query.Balances.Holds.value.enc([
        { id: sessionReason, amount: 999n },
        ...amounts.map((amount) => ({ id: delegationReason, amount })),
      ]),
    )

  const backed = (account: string, amount: bigint) => [
    delegated(account, amount),
    native(account, amount),
  ]
  expect(f.run([f.ready, ...backed(proxy, 30n)])).toEqual([ok])
  const scans = f.runner.sdk.counters.prefixScans
  const proxyStake = 10n
  const memberStake = 20n
  expect(
    f.run([...backed(proxy, proxyStake), ...backed(member, memberStake)]),
  ).toEqual([ok])
  const reducedStake = proxyStake - 1n
  expect(
    f.run([
      native(proxy, reducedStake),
      remove(delegated(member, memberStake)),
    ]),
  ).toMatchSnapshot("insufficient backing and an orphaned hold")
  const reduced = delegated(proxy, reducedStake)
  expect(f.run([reduced, native(member)])).toEqual([ok])
  const duplicate = native(proxy, 1n, reducedStake - 1n)
  expect(f.run([duplicate])).toMatchSnapshot(
    "duplicate holds with the correct total",
  )
  expect(f.run([remove(reduced), remove(duplicate)])).toEqual([ok])
  expect(f.runner.sdk.counters.prefixScans).toBe(scans)
})

test("delegation agents back active and unlocking stake after pending obligations", async () => {
  using f = await fixture(assetHubGenesis, {
    delegatedStakingAgentStakeCoverage,
  })
  const {
    query: { DelegatedStaking, Staking },
  } = await getTypedCodecs(assetHub)
  const account = f.address(1)
  const controller = f.address(2)
  const unrelated = f.address(3)
  const agent = (total: bigint, slash: bigint, withdrawals: bigint) =>
    f.row(
      f.key("DelegatedStaking", "Agents", account),
      DelegatedStaking.Agents.value.enc({
        payee: account,
        total_delegated: total,
        pending_slash: slash,
        unclaimed_withdrawals: withdrawals,
      }),
    )
  const bond = f.row(
    f.key("Staking", "Bonded", account),
    Staking.Bonded.value.enc(controller),
  )
  const virtual = f.row(
    f.key("Staking", "VirtualStakers", account),
    Staking.VirtualStakers.value.enc(null),
  )
  const validator = f.row(
    f.key("Staking", "Validators", account),
    Staking.Validators.value.enc({ commission: 0, blocked: false }),
  )
  const active = 40n
  const unlocked = 20n
  const ledger = (stash: string, unlocking: bigint) =>
    f.row(
      f.key("Staking", "Ledger", controller),
      Staking.Ledger.value.enc({
        stash,
        total: active + unlocking,
        active,
        unlocking: [{ value: unlocking, era: 2 }],
      }),
    )
  expect(f.run([f.ready, agent(0n, 0n, 0n)])).toEqual([ok])
  const backedLedger = ledger(account, unlocked)
  expect(f.run([agent(100n, 25n, 15n), bond, virtual, backedLedger])).toEqual([
    ok,
  ])
  const scans = f.runner.sdk.counters.prefixScans
  expect(f.run([ledger(account, unlocked + 1n)])).toMatchSnapshot(
    "overspent unlock",
  )
  expect(f.run([ledger(unrelated, unlocked)])).toMatchSnapshot(
    "wrong ledger stash",
  )
  expect(f.run([backedLedger, remove(virtual)])).toMatchSnapshot(
    "missing virtual staker",
  )
  expect(f.run([virtual, validator])).toMatchSnapshot("agent is a validator")
  expect(f.run([remove(validator), remove(bond)])).toMatchSnapshot(
    "unbonded agent",
  )
  const slash = 15n
  expect(
    f.run([agent(slash, slash, 0n), remove(virtual), remove(backedLedger)]),
  ).toEqual([ok])
  expect(f.runner.sdk.counters.prefixScans).toBe(scans)
})

test("native reserves cover holds and disjoint deposits charged to the same payer", async () => {
  using f = await fixture(assetHubGenesis, { nativeReserveObligationsCovered })
  const {
    query: { Balances, Multisig, Proxy: proxyQuery },
  } = await getTypedCodecs(assetHub)
  const payer = f.address(1)
  const delegate = f.address(2)
  const multisigAccount = f.address(3)
  const reserved = (owner: number, value: bigint) =>
    f.account(owner, [1, 0, 0, { reserved: value }])
  const hold = (amount: bigint) =>
    f.row(
      f.key("Balances", "Holds", payer),
      Balances.Holds.value.enc([{ id: sessionReason, amount }]),
    )
  const proxy = f.row(
    f.key("Proxy", "Proxies", payer),
    proxyQuery.Proxies.value.enc([
      [
        {
          delegate,
          proxy_type: { type: "NonTransfer", value: undefined },
          delay: 0,
        },
      ],
      25n,
    ]),
  )
  const announcement = f.row(
    f.key("Proxy", "Announcements", delegate),
    proxyQuery.Announcements.value.enc([
      [{ real: payer, call_hash: relayGenesis, height: 7 }],
      7n,
    ]),
  )
  const multisig = f.row(
    f.key("Multisig", "Multisigs", multisigAccount, relayGenesis),
    Multisig.Multisigs.value.enc({
      when: { height: 2, index: 1 },
      deposit: 20n,
      depositor: payer,
      approvals: [payer],
    }),
  )

  expect(
    f.run([
      f.ready,
      reserved(1, 100n),
      reserved(2, 7n),
      announcement,
      proxy,
      hold(60n),
    ]),
  ).toEqual([ok])
  const scans = f.runner.sdk.counters.prefixScans
  expect(f.run([multisig])).toMatchObject([
    {
      status: "error",
      details: {
        count: 1,
        jointOnly: 1,
        accounts: [
          {
            account: payer,
            required: "105",
            reserved: "100",
            held: "60",
            proxy: "25",
            announcement: "0",
            multisig: "20",
          },
        ],
      },
    },
  ])
  expect(f.run([reserved(1, 106n)])).toEqual([ok])
  expect(f.run([remove(reserved(2, 7n))])).toMatchObject([
    {
      status: "error",
      details: {
        count: 1,
        jointOnly: 0,
        accounts: [{ account: delegate, required: "7", reserved: "0" }],
      },
    },
  ])
  expect(f.run([remove(announcement), hold(62n)])).toMatchObject([
    {
      status: "error",
      details: { accounts: [{ account: payer, required: "107" }] },
    },
  ])
  expect(f.run([remove(multisig)])).toEqual([ok])
  expect(f.runner.sdk.counters.prefixScans).toBe(scans)
})

test("nomination pools reconcile derived accounts, membership and active plus unlocking stake", async () => {
  using f = await fixture(assetHubGenesis, { nominationPoolsIntegrity })
  const { query } = await getTypedCodecs(assetHub)
  const { NominationPools, Staking } = query
  const id = 0x01020304
  const bonded = AccountId(0).dec(
    Uint8Array.fromHex(`6d6f646c70792f6e6f706c730004030201${"00".repeat(15)}`),
  )
  const controller = f.address(2)
  const pool = (member_counter: number) =>
    f.row(
      f.key("NominationPools", "BondedPools", id),
      NominationPools.BondedPools.value.enc({
        member_counter,
        points: 5n,
        commission: {
          current: undefined,
          max: undefined,
          change_rate: undefined,
          throttle_from: undefined,
          claim_permission: undefined,
        },
        state: { type: "Open", value: undefined },
        roles: {
          depositor: f.address(1),
          root: undefined,
          nominator: undefined,
          bouncer: undefined,
        },
      }),
    )
  const member = (account: number, pool_id: number) =>
    f.row(
      f.key("NominationPools", "PoolMembers", f.address(account)),
      NominationPools.PoolMembers.value.enc({
        pool_id,
        points: 5n,
        last_recorded_reward_counter: 0n,
        unbonding_eras: [],
      }),
    )
  const bond = f.row(
    f.key("Staking", "Bonded", bonded),
    Staking.Bonded.value.enc(controller),
  )
  const ledger = (active: bigint, unlocking: bigint) =>
    f.row(
      f.key("Staking", "Ledger", controller),
      Staking.Ledger.value.enc({
        stash: bonded,
        active,
        total: active + unlocking,
        unlocking: [{ value: unlocking, era: 5 }],
      }),
    )
  const lookup = (account: string) =>
    f.row(
      f.key("NominationPools", "ReversePoolIdLookup", account),
      NominationPools.ReversePoolIdLookup.value.enc(id),
    )
  const total = (value: bigint) =>
    f.row(
      f.key("NominationPools", "TotalValueLocked"),
      NominationPools.TotalValueLocked.value.enc(value),
    )
  expect(f.run([f.ready])).toEqual([ok])
  expect(
    f.run([
      pool(2),
      member(1, id),
      member(3, id + 1),
      bond,
      ledger(12n, 8n),
      total(12n),
      lookup(f.address(4)),
    ]),
  ).toMatchSnapshot(
    "wrong total and membership with an incorrect reverse lookup",
  )
  expect(
    f.run([
      pool(1),
      remove(member(3, id + 1)),
      total(20n),
      remove(lookup(f.address(4))),
      lookup(bonded),
    ]),
  ).toEqual([ok])
  expect(f.run([ledger(9n, 11n)])).toEqual([ok])
  expect(f.run([remove(ledger(9n, 11n)), total(0n)])).toEqual([ok])
  expect(
    f.run([
      remove(pool(1)),
      remove(lookup(bonded)),
      remove(member(1, id)),
      remove(bond),
    ]),
  ).toEqual([ok])
})

test("PSM reconciles approved pairs with the correct reserve route and decimal scaling", async () => {
  using f = await fixture(assetHubGenesis, { psmIntegrity })
  const { query } = await getTypedCodecs(assetHub)
  const { Psm, Assets, ForeignAssets } = query
  type Location = { parents: number; interior: XcmV5Junctions }
  const prefix = { type: "PalletInstance", value: 50 } as const
  const index = (value: bigint) => ({ type: "GeneralIndex", value }) as const
  const internal: Location = {
    parents: 0,
    interior: { type: "X2", value: [prefix, index(1n)] },
  }
  const trustBacked: Location = {
    parents: 0,
    interior: {
      type: "X3",
      value: [prefix, index(2n), { type: "OnlyChild", value: undefined }],
    },
  }
  const sameTrustBackedAsset: Location = {
    parents: 0,
    interior: { type: "X2", value: [prefix, index(2n)] },
  }
  const foreign: Location = {
    parents: 1,
    interior: { type: "X1", value: { type: "Parachain", value: 2034 } },
  }
  const unapproved: Location = {
    parents: 1,
    interior: { type: "Here", value: undefined },
  }
  // SCALE bytes for the internal asset location are 0 parents, then X2(Assets, GeneralIndex(1)).
  const reserve = AccountId(0).dec(
    Blake2256(
      Buffer.concat([
        Buffer.from("modlpy/pegsm"),
        Uint8Array.fromHex("000204320504"),
      ]),
    ),
  )
  const instance = (external_count: number) =>
    f.row(
      f.key("Psm", "Psm", internal),
      Psm.Psm.value.enc({
        fee_destination: f.address(1),
        max_debt: 10_000n,
        min_swap_amount: 1n,
        internal_decimals: 4,
        external_count,
      }),
    )
  const market = (location: Location, decimals: number) =>
    f.row(
      f.key("Psm", "ExternalAssets", internal, location),
      Psm.ExternalAssets.value.enc({
        status: { type: "AllEnabled", value: undefined },
        decimals,
      }),
    )
  const debt = (location: Location, amount: bigint) =>
    f.row(
      f.key("Psm", "PsmDebt", internal, location),
      Psm.PsmDebt.value.enc(amount),
    )
  const fields = {
    reason: { type: "Sufficient", value: undefined },
    status: { type: "Liquid", value: undefined },
  } as const
  const localReserve = (balance: bigint) =>
    f.row(
      f.key("Assets", "Account", 2, reserve),
      Assets.Account.value.enc({ ...fields, balance }),
    )
  const foreignReserve = (balance: bigint) =>
    f.row(
      f.key("ForeignAssets", "Account", foreign, reserve),
      ForeignAssets.Account.value.enc({ ...fields, balance }),
    )
  expect(
    f.run([
      f.ready,
      instance(1),
      market(trustBacked, 2),
      market(foreign, 6),
      debt(trustBacked, 1_099n),
      debt(foreign, 2n),
      debt(unapproved, 1n),
      localReserve(9n),
      foreignReserve(199n),
    ]),
  ).toMatchSnapshot(
    "uncovered local and foreign reserves with an unapproved pair",
  )
  expect(
    f.run([
      instance(2),
      localReserve(10n),
      foreignReserve(200n),
      remove(debt(unapproved, 1n)),
    ]),
  ).toEqual([ok])
  expect(
    f.run([
      instance(3),
      market(sameTrustBackedAsset, 2),
      debt(sameTrustBackedAsset, 800n),
    ]),
  ).toMatchObject([{ kind: "evaluated", status: "error" }])
  expect(f.run([localReserve(18n)])).toEqual([ok])
  expect(
    f.run([
      instance(2),
      remove(market(sameTrustBackedAsset, 2)),
      remove(debt(sameTrustBackedAsset, 800n)),
      localReserve(10n),
    ]),
  ).toEqual([ok])
  expect(f.run([remove(localReserve(10n)), debt(trustBacked, 99n)])).toEqual([
    ok,
  ])
  expect(f.run([debt(foreign, (1n << 128n) - 1n)])[0]).toMatchObject({
    kind: "execution-error",
  })
  expect(f.run([debt(foreign, 2n)])).toEqual([ok])

  const upgradedMetadata = decAnyMetadata(f.runtime.installed.metadata)
  if (upgradedMetadata.metadata.tag !== "v14")
    throw new Error("Expected Asset Hub reference metadata v14")
  const assets = upgradedMetadata.metadata.value.pallets.find(
    ({ name }) => name === "Assets",
  )
  if (!assets) throw new Error("Missing Assets pallet in reference metadata")
  assets.index = 248
  const upgradedBytes = metadata.enc(upgradedMetadata)
  const upgradedRuntime = {
    ...f.runtime,
    installed: {
      ...f.runtime.installed,
      metadata: upgradedBytes,
      metadataHash: toHex(Blake2256(upgradedBytes)),
      codeHash: assetHubGenesis,
    },
  } as const
  const movedAsset: Location = {
    parents: 0,
    interior: { type: "X2", value: [{ ...prefix, value: 248 }, index(2n)] },
  }
  expect(
    f.run(
      [
        remove(market(trustBacked, 2)),
        remove(debt(trustBacked, 99n)),
        market(movedAsset, 2),
        debt(movedAsset, 1_000n),
        localReserve(10n),
      ],
      upgradedRuntime,
    ),
  ).toEqual([ok])
})

test("the asset bound skips destruction and defers during a migration", async () => {
  using f = await fixture(assetHubGenesis, { assetSufficientAccounts })
  const initial = f.run([f.ready, f.asset(1, 2, 3), f.asset(2, 0, 1, true)])
  expect(initial[0]).toMatchSnapshot("asset counters exceed the bound")
  expect(f.run([f.asset(1, 3, 3)])[0]).toMatchObject({ status: "ok" })
  const upgraded = f.withCodeHash(relayGenesis)
  expect(f.run([], upgraded)).toEqual([ok])
  const cursor = f.cursor()
  expect(f.run([cursor], upgraded)[0]?.kind).toBe("deferred")
  expect(f.run([remove(cursor)], upgraded)[0]?.kind).toBe("unsupported")
})

test("Revive checks bytecode, both reference types and both account mappings", async () => {
  using f = await fixture(assetHubGenesis, reviveChecks)
  const {
    query: { Revive },
  } = await getTypedCodecs(assetHub)
  const abc =
    "0x4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45"
  const missing = toHex(new Uint8Array(32).fill(1))
  const zero = toHex(new Uint8Array(32))
  const ethAddress = toHex(new Uint8Array(20).fill(0x14))
  const ethDerived = new Uint8Array(32).fill(0xee)
  ethDerived.fill(0x14, 0, 20)
  const fromZero = "0x88386fc84ba6bc95484008f6362f93160ef3e563"
  const key = (id: number) => toHex(new Uint8Array(20).fill(id))
  const pristine = (value: Uint8Array) =>
    f.row(
      f.key("Revive", "PristineCode", abc),
      Revive.PristineCode.value.enc(value),
    )
  const info = (hash: Hex, refcount: bigint) =>
    f.row(
      f.key("Revive", "CodeInfoOf", hash),
      Revive.CodeInfoOf.value.enc({
        owner: f.address(1),
        deposit: 0n,
        refcount,
        code_len: 3,
        code_type: { type: "Evm", value: undefined },
        behaviour_version: 0,
      }),
    )
  const contractInfo = {
    trie_id: new Uint8Array(),
    code_hash: abc,
    storage_bytes: 0,
    storage_items: 0,
    storage_byte_deposit: 0n,
    storage_item_deposit: 0n,
    storage_base_deposit: 0n,
    immutable_data_len: 0,
  }
  const account = (
    id: number,
    account_type: Parameters<
      typeof Revive.AccountInfoOf.value.enc
    >[0]["account_type"],
  ) =>
    f.row(
      f.key("Revive", "AccountInfoOf", key(id)),
      Revive.AccountInfoOf.value.enc({ account_type, dust: 0 }),
    )
  const original = (address: Hex, owner: string) =>
    f.row(
      f.key("Revive", "OriginalAccount", address),
      Revive.OriginalAccount.value.enc(owner),
    )
  const content = pristine(Buffer.from("abc"))
  const goodInfo = info(abc, 2n)
  const contract = account(1, { type: "Contract", value: contractInfo })
  const delegated = account(2, {
    type: "DelegatedEOA",
    value: {
      delegate_target: key(1),
      contract_info: contractInfo,
    },
  })
  const badOriginal = original(ethAddress, f.address(0))
  const okResults = Array(2).fill(ok)

  expect(
    f.run([
      f.ready,
      content,
      goodInfo,
      contract,
      delegated,
      account(3, {
        type: "DelegatedEOA",
        value: { contract_info: { ...contractInfo, code_hash: zero } },
      }),
      account(4, { type: "EOA", value: undefined }),
      original(fromZero, f.address(0)),
      original(ethAddress, AccountId(0).dec(ethDerived)),
    ]),
  ).toEqual(okResults)
  expect(
    f.run([
      pristine(Buffer.from("abd")),
      badOriginal,
      info(abc, 1n),
      info(missing, 0n),
    ]),
  ).toMatchSnapshot("mismatched bytecode, mapping, metadata and refcount")
  expect(
    f.run([
      content,
      original(ethAddress, AccountId(0).dec(ethDerived)),
      remove(goodInfo),
      remove(info(missing, 0n)),
    ]),
  ).toMatchSnapshot("missing metadata and referenced hash")
  expect(f.run([goodInfo])).toEqual(okResults)
  const scans = f.runner.sdk.counters.prefixScans
  const projections = f.runner.sdk.counters.projections
  expect(
    f.run([
      original(
        key(6),
        AccountId(0).dec(new Uint8Array(32).fill(0xee).fill(6, 0, 20)),
      ),
    ]),
  ).toEqual(okResults)
  expect(f.runner.sdk.counters.projections - projections).toBe(1)
  expect(f.runner.sdk.counters.prefixScans).toBe(scans)
})

test("staking voters can stay in the rebag queue until their list entries are installed", async () => {
  using f = await fixture(assetHubGenesis, { stakingVoterMembership })
  const {
    query: { Staking, VoterList },
  } = await getTypedCodecs(assetHub)
  const nominatorAccount = f.address(1)
  const validatorAccount = f.address(2)
  const nominator = f.row(
    f.key("Staking", "Nominators", nominatorAccount),
    Staking.Nominators.value.enc({
      targets: [validatorAccount],
      submitted_in: 1,
      suppressed: false,
    }),
  )
  const validator = f.row(
    f.key("Staking", "Validators", validatorAccount),
    Staking.Validators.value.enc({ commission: 0, blocked: false }),
  )
  const node = (id: string) =>
    f.row(
      f.key("VoterList", "ListNodes", id),
      VoterList.ListNodes.value.enc({
        id,
        prev: undefined,
        next: undefined,
        bag_upper: 100n,
        score: 100n,
      }),
    )
  const pending = f.row(
    f.key("VoterList", "PendingRebag", validatorAccount),
    VoterList.PendingRebag.value.enc(null),
  )
  expect(
    f.run([f.ready, nominator, validator, node(nominatorAccount), pending]),
  ).toEqual([ok])
  const scans = f.runner.sdk.counters.prefixScans
  expect(
    f.run([remove(node(nominatorAccount)), node(f.address(3))]),
  ).toMatchObject([
    {
      status: "error",
      details: { count: 1, accounts: [nominatorAccount] },
    },
  ])
  expect(
    f.run([node(nominatorAccount), remove(pending), node(validatorAccount)]),
  ).toEqual([ok])
  expect(f.run([remove(validator)])).toEqual([ok])
  expect(f.run([validator, remove(node(validatorAccount))])).toMatchObject([
    {
      status: "error",
      details: { count: 1, accounts: [validatorAccount] },
    },
  ])
  expect(f.run([pending])).toEqual([ok])
  expect(f.runner.sdk.counters.prefixScans).toBe(scans)
})

test("voter bags allow pending rebags and check links and unique reachability", async () => {
  using f = await fixture(assetHubGenesis, { voterListIntegrity })
  const {
    query: { VoterList },
  } = await getTypedCodecs(assetHub)
  const [first, second] = new StorageCodecs().constant(
    f.runtime.installed,
    "VoterList",
    "BagThresholds",
    (value) => value as bigint[],
  )
  if (first === undefined || second === undefined)
    throw new Error("Missing fixture thresholds")
  const addr = (id?: number) => (id === undefined ? undefined : f.address(id))
  const node = (
    id: number,
    upper: bigint,
    score: bigint,
    prev?: number,
    next?: number,
  ) =>
    f.row(
      f.key("VoterList", "ListNodes", f.address(id)),
      VoterList.ListNodes.value.enc({
        id: f.address(id),
        prev: addr(prev),
        next: addr(next),
        bag_upper: upper,
        score,
      }),
    )
  const bag = (upper: bigint, head?: number, tail?: number) =>
    f.row(
      f.key("VoterList", "ListBags", upper),
      VoterList.ListBags.value.enc({ head: addr(head), tail: addr(tail) }),
    )
  const count = (total: number) =>
    f.row(
      f.key("VoterList", "CounterForListNodes"),
      VoterList.CounterForListNodes.value.enc(total),
    )
  const maximum = (1n << 64n) - 1n

  expect(
    f.run([
      f.ready,
      count(4),
      bag(first, 1, 2),
      bag(second, 3, 3),
      bag(maximum, 4, 4),
      node(1, first, first, undefined, 2),
      node(2, first, 0n, 1),
      node(3, second, first + 1n),
      node(4, maximum, maximum),
    ]),
  ).toEqual([ok])
  const scans = f.runner.sdk.counters.prefixScans
  expect(f.run([node(2, first, first + 1n, 1)])).toEqual([ok])
  const inactiveBag = bag(first - 1n, 5, 5)
  const inactiveVoter = node(5, first - 1n, 0n)
  expect(f.run([inactiveBag, inactiveVoter, count(5)])).toMatchSnapshot(
    "a consistent bag with an inactive bound is unreachable",
  )
  expect(f.run([remove(inactiveBag), remove(inactiveVoter), count(4)])).toEqual(
    [ok],
  )
  expect(
    f.run([
      node(2, first, first + 1n, undefined, 1),
      bag(second, 1, 2),
      node(5, maximum, maximum, 6, 6),
      node(6, maximum, maximum, 5, 5),
      count(5),
    ]),
  ).toMatchSnapshot(
    "nonreciprocal cycle, shared head and three unreachable nodes",
  )
  expect(
    f.run([
      node(2, first, 0n, 1),
      bag(second, 3, 3),
      count(4),
      f.row(f.key("VoterList", "ListNodes", f.address(5)), null),
      f.row(f.key("VoterList", "ListNodes", f.address(6)), null),
    ]),
  ).toEqual([ok])
  expect(f.run([bag(first, 1, 3), bag(second)])).toMatchSnapshot(
    "wrong tail and stored empty bag",
  )
  expect(f.run([bag(first, 1, 2), bag(second, 3, 3)])).toEqual([ok])
  expect(f.runner.sdk.counters.prefixScans).toBe(scans)
})

test("election hashes and signed scores follow phase changes and the current round", async () => {
  using f = await fixture(assetHubGenesis, electionChecks)
  const {
    query: { MultiBlockElection: election, MultiBlockElectionSigned: signed },
  } = await getTypedCodecs(assetHub)
  const phase = (
    value: Parameters<typeof election.CurrentPhase.value.enc>[0],
  ) =>
    f.row(
      f.key("MultiBlockElection", "CurrentPhase"),
      election.CurrentPhase.value.enc(value),
    )
  const round = (value: number) =>
    f.row(f.key("MultiBlockElection", "Round"), election.Round.value.enc(value))
  const voterHash =
    "0x5fc864c96f51b7e61ba8555649df2c8e0161264512f2958414d7b3de798d90ca"
  const targetHash =
    "0x507041bd63d34c9d492fe6de1c4650a55f548ca2a453b23136e86a940dcb97cc"
  const voterPage = (roundId: number, page: number) =>
    f.row(
      f.key("MultiBlockElection", "PagedVoterSnapshot", roundId, page),
      election.PagedVoterSnapshot.value.enc([
        [f.address(2), 3n, [f.address(1)]],
      ]),
    )
  const voterDigest = (roundId: number, page: number, hash: Hex) =>
    f.row(
      f.key("MultiBlockElection", "PagedVoterSnapshotHash", roundId, page),
      election.PagedVoterSnapshotHash.value.enc(hash),
    )
  const targets = f.row(
    f.key("MultiBlockElection", "PagedTargetSnapshot", 7, 2),
    election.PagedTargetSnapshot.value.enc([f.address(1)]),
  )
  const targetDigest = f.row(
    f.key("MultiBlockElection", "PagedTargetSnapshotHash", 7, 2),
    election.PagedTargetSnapshotHash.value.enc(targetHash),
  )
  const score = { minimal_stake: 1n, sum_stake: 2n, sum_stake_squared: 3n }
  const scores = (...items: [number, typeof score][]) =>
    f.row(
      f.key("MultiBlockElectionSigned", "SortedScores", 7),
      signed.SortedScores.value.enc(
        items.map(([id, value]) => [f.address(id), value]),
      ),
    )
  const ranking = scores([1, score], [2, score])
  const submission = (id: number, claimed = score) =>
    f.row(
      f.key(
        "MultiBlockElectionSigned",
        "SubmissionMetadataStorage",
        7,
        f.address(id),
      ),
      signed.SubmissionMetadataStorage.value.enc({
        deposit: 0n,
        fee: 0n,
        reward: 0n,
        base: 0n,
        claimed_score: claimed,
        pages: [],
      }),
    )
  const okResults = Array(2).fill(ok)

  expect(
    f.run([
      f.ready,
      round(7),
      phase({ type: "Snapshot", value: 2 }),
      voterPage(6, 1),
      f.row(
        f.key("MultiBlockElection", "PagedVoterSnapshotHash", 6, 1),
        new Uint8Array(33),
      ),
      voterPage(7, 2),
      voterDigest(7, 2, voterHash),
      targets,
      targetDigest,
      ranking,
    ]),
  ).toEqual(okResults)
  expect(
    f.run([
      phase({ type: "Signed", value: 50 }),
      voterDigest(7, 2, targetHash),
      voterDigest(7, 1, voterHash),
      remove(targetDigest),
      submission(1, { ...score, sum_stake_squared: 4n }),
    ]),
  ).toMatchSnapshot(
    "wrong digest, orphan hash, missing hash and incorrect signed scores",
  )
  expect(
    f.run([
      voterDigest(7, 2, voterHash),
      voterPage(7, 1),
      targetDigest,
      submission(1),
      submission(2),
    ]),
  ).toEqual(okResults)
  expect(f.run([scores([1, score], [1, score])])[0]).toMatchSnapshot(
    "duplicate submitter and unranked metadata",
  )
  const stronger = { ...score, sum_stake_squared: 2n }
  expect(
    f.run([submission(2, stronger), scores([2, stronger], [1, score])])[0],
  ).toMatchSnapshot("stronger score before weaker score")
  expect(f.run([scores([1, score], [2, stronger])])).toEqual(okResults)
  expect(
    f.run([
      phase({ type: "SignedValidation", value: 51 }),
      remove(submission(2)),
    ]),
  ).toEqual(okResults)
  expect(
    f.run([
      round(8),
      phase({ type: "Off", value: undefined }),
      remove(targets),
    ]),
  ).toEqual(okResults)
  expect(
    f.run([
      phase({ type: "Snapshot", value: 1 }),
      voterPage(8, 1),
      voterDigest(8, 1, voterHash),
    ]),
  ).toEqual(okResults)
  expect(
    f
      .run([
        f.row(
          f.key("MultiBlockElection", "PagedVoterSnapshotHash", 8, 1),
          new Uint8Array(33),
        ),
      ])
      .map(({ kind }) => kind),
  ).toEqual(["evaluated", "execution-error"])
  expect(f.run([voterDigest(8, 1, voterHash)])).toEqual(okResults)
})

test("a contextual alias has exactly one reciprocal owner within its collection", async () => {
  using f = await fixture(assetHubGenesis, { aliasAccountMappings })
  const {
    query: { AliasAccounts: aliases },
  } = await getTypedCodecs(assetHub)
  const ca = { context: relayGenesis, alias: assetHubGenesis }
  const account = (
    id: number,
    collection: Hex = assetHubGenesis,
    revision = 1,
  ) =>
    f.row(
      f.key("AliasAccounts", "AccountToAlias", f.address(id)),
      aliases.AccountToAlias.value.enc({
        collection,
        ca,
        ring: revision,
        revision,
      }),
    )
  const owner = (id: number, collection: Hex = assetHubGenesis) =>
    f.row(
      f.key("AliasAccounts", "AliasToAccount", collection, ca),
      aliases.AliasToAccount.value.enc(f.address(id)),
    )
  expect(f.run([f.ready])).toEqual([ok])
  expect(
    f.run([
      account(1),
      owner(1),
      account(2, relayGenesis),
      owner(2, relayGenesis),
    ]),
  ).toEqual([ok])
  const scans = f.runner.sdk.counters.prefixScans
  const stamp = f.row(
    f.key("AliasAccounts", "StaleSince", f.address(1)),
    aliases.StaleSince.value.enc(9n),
  )
  expect(f.run([stamp])).toEqual([ok])
  expect(f.run([account(1, assetHubGenesis, 2), remove(stamp)])).toEqual([ok])
  expect(f.run([remove(owner(1))])).toMatchSnapshot("missing alias owner")
  expect(f.run([owner(3)])).toMatchSnapshot("mismatched owner")
  expect(f.run([remove(account(1))])).toMatchSnapshot("missing account alias")
  expect(f.run([account(3)])).toEqual([ok])
  expect(f.run([remove(account(3)), remove(owner(3))])).toEqual([ok])
  expect(f.run([account(1), owner(1), stamp])).toEqual([ok])
  expect(f.run([remove(account(1)), remove(owner(1))])).toMatchSnapshot(
    "orphaned retention stamp",
  )
  expect(f.run([remove(stamp)])).toEqual([ok])
  expect(f.runner.sdk.counters.prefixScans).toBe(scans)
})
