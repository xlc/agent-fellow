import { expect, test } from "bun:test"
import { AccountId, Blake2256 } from "@polkadot-api/substrate-bindings"
import { getTypedCodecs } from "polkadot-api"
import {
  assetHub,
  collectives,
  coretime,
  people,
  relay,
  type XcmV5Junctions,
} from "../../.papi/descriptors/dist/index.js"
import * as assetAccounting from "../../checks/asset-hub/accounting.ts"
import { assetPrecompileIndexes } from "../../checks/asset-hub/asset-precompiles.ts"
import { assetSufficientAccounts } from "../../checks/asset-hub/asset-sufficient-accounts.ts"
import * as bounties from "../../checks/asset-hub/bounties.ts"
import * as convictionVoting from "../../checks/asset-hub/conviction-voting.ts"
import { delegatedStakingIntegrity } from "../../checks/asset-hub/delegated-staking.ts"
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
import { voterListIntegrity } from "../../checks/asset-hub/voter-list.ts"
import * as alliance from "../../checks/collectives/alliance.ts"
import * as membersAndSalary from "../../checks/collectives/members-and-salary.ts"
import {
  ambassadorRanks,
  ambassadorVoteReferences,
  fellowshipRanks,
  fellowshipVoteReferences,
  secretaryRanks,
} from "../../checks/collectives/ranks.ts"
import * as broker from "../../checks/coretime/broker.ts"
import * as identity from "../../checks/people/identity.ts"
import * as individuality from "../../checks/people/individuality.ts"
import * as relayConsensus from "../../checks/relay/consensus.ts"
import * as relayHistory from "../../checks/relay/history.ts"
import * as relayMessaging from "../../checks/relay/messaging.ts"
import * as relayMmr from "../../checks/relay/mmr.ts"
import * as relayParas from "../../checks/relay/paras.ts"
import * as stakingForwarding from "../../checks/relay/staking-forwarding.ts"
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
    row,
    key,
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
      pallet = "Assets",
    ) {
      const owner = address(id)
      return row(
        key(pallet, "Asset", id),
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

test.each(runtimes.map(({ genesis }) => genesis))(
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
      if (genesis !== assetHubGenesis)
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

test.each([
  assetHubGenesis,
  collectivesGenesis,
  coretimeGenesis,
  peopleGenesis,
] as const)(
  "parachain consensus reads the pinned layouts on %s",
  async (genesis) => {
    const f = await fixture(genesis, parachainConsensus)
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
    try {
      expect(f.run([f.ready])).toEqual(
        Array(5).fill({ kind: "evaluated", status: "ok" }),
      )
      expect(
        f
          .run(snapshot(false))
          .map((outcome) => outcome.kind === "evaluated" && outcome.status),
      ).toEqual(Array(5).fill("error"))
      expect(f.run(snapshot(true))).toEqual(
        Array(5).fill({ kind: "evaluated", status: "ok" }),
      )
    } finally {
      f.runner.dispose()
    }
  },
)

test("relay authority and BABE checks report invalid state and clear on replacement data", async () => {
  const f = await fixture(relayGenesis, relayConsensus)
  const { query } = await getTypedCodecs(relay)
  const byteKey = `0x${"01".repeat(32)}` as const
  const beefyKey = `0x02${"01".repeat(32)}` as const
  const {
    AuthorityDiscovery,
    Babe,
    Grandpa,
    Beefy,
    System,
    AccumulateForward,
    Session,
  } = query
  const keys = {
    grandpa: byteKey,
    babe: byteKey,
    para_validator: byteKey,
    para_assignment: byteKey,
    authority_discovery: byteKey,
    beefy: beefyKey,
  }
  const steps = (valid: boolean) => [
    f.ready,
    f.row(
      f.key("Session", "QueuedKeys"),
      Session.QueuedKeys.value.enc([
        [f.address(1), keys],
        [f.address(valid ? 2 : 1), keys],
      ]),
    ),
    f.row(
      f.key("AuthorityDiscovery", "Keys"),
      AuthorityDiscovery.Keys.value.enc(valid ? [byteKey] : [byteKey, byteKey]),
    ),
    f.row(f.key("Babe", "GenesisSlot"), Babe.GenesisSlot.value.enc(10n)),
    f.row(
      f.key("Babe", "CurrentSlot"),
      Babe.CurrentSlot.value.enc(valid ? 10n : 9n),
    ),
    f.row(
      f.key("Babe", "EpochConfig"),
      valid
        ? Babe.EpochConfig.value.enc({
            c: [1n, 4n],
            allowed_slots: { type: "PrimarySlots", value: undefined },
          })
        : null,
    ),
    f.row(
      f.key("Babe", "SkippedEpochs"),
      Babe.SkippedEpochs.value.enc(
        valid
          ? [
              [10n, 1],
              [12n, 2],
            ]
          : [
              [10n, 1],
              [9n, 2],
            ],
      ),
    ),
    f.row(
      f.key("Grandpa", "Authorities"),
      Grandpa.Authorities.value.enc(
        valid
          ? [[byteKey, 1n]]
          : [
              [byteKey, 1n],
              [byteKey, 1n],
            ],
      ),
    ),
    f.row(
      f.key("Beefy", "NextAuthorities"),
      Beefy.NextAuthorities.value.enc(
        valid ? [beefyKey] : [beefyKey, beefyKey],
      ),
    ),
    f.row(f.key("System", "Number"), System.Number.value.enc(10)),
    f.row(
      f.key("AccumulateForward", "LastForwardBlock"),
      AccumulateForward.LastForwardBlock.value.enc(valid ? 10 : 11),
    ),
  ]
  try {
    expect(f.run([f.ready])).toEqual(
      Array(8).fill({ kind: "evaluated", status: "ok" }),
    )
    const invalid = f.run(steps(false))
    expect(
      invalid.filter(
        (outcome) => outcome.kind === "evaluated" && outcome.status === "error",
      ),
    ).toHaveLength(8)
    expect(f.run(steps(true))).toEqual(
      Array(8).fill({ kind: "evaluated", status: "ok" }),
    )
  } finally {
    f.runner.dispose()
  }
})

test.each([collectivesGenesis, coretimeGenesis, peopleGenesis] as const)(
  "forwarding uses current relay validation data and falls back to the saved relay height on %s",
  async (genesis) => {
    const f = await fixture(genesis, { parachainForwardBlockBounds })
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
    try {
      expect(f.run([f.ready, saved, forward, current])).toEqual([
        { kind: "evaluated", status: "ok" },
      ])
      expect(f.run([{ ...current, value: null }])[0]).toMatchObject({
        kind: "evaluated",
        status: "error",
      })
      expect(f.run([{ ...forward, value: null }])).toEqual([
        { kind: "evaluated", status: "ok" },
      ])
    } finally {
      f.runner.dispose()
    }
  },
)

const sessionReason = {
  type: "Session",
  value: { type: "Keys", value: undefined },
} as const
const poolReason = {
  type: "NominationPools",
  value: { type: "PoolMinBalance", value: undefined },
} as const

test.each(runtimes)(
  "balances checks decode chain-local reason variants on $specName",
  async ({ genesis, descriptor }) => {
    const checks = Object.fromEntries(
      Object.entries(await balanceReasonChecks(descriptor, genesis)).filter(
        ([name]) => name.endsWith("Reasons"),
      ),
    )
    const f = await fixture(genesis, checks)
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
    try {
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
      expect(
        f.run([
          f.row(holds, null),
          ...freezes.map((row) => ({ ...row, value: null })),
        ]),
      ).toEqual(
        Array(Object.keys(checks).length).fill({
          kind: "evaluated",
          status: "ok",
        }),
      )
      expect(f.runner.sdk.counters.prefixScans).toBe(scans)
    } finally {
      f.runner.dispose()
    }
  },
)

test.each(runtimes)(
  "balance joins track changes to source and account rows on $specName",
  async ({ genesis, descriptor }) => {
    const checks = Object.fromEntries(
      Object.entries(await balanceReasonChecks(descriptor, genesis)).filter(
        ([name]) => name.endsWith("Covered"),
      ),
    )
    const f = await fixture(genesis, checks)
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
    try {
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
    } finally {
      f.runner.dispose()
    }
  },
)

test.each([relayGenesis, assetHubGenesis, peopleGenesis] as const)(
  "migration health observes a stuck FRAME cursor on %s",
  async (genesis) => {
    const f = await fixture(genesis, { migrationHealth })
    try {
      expect(f.run([f.ready])).toEqual([{ kind: "evaluated", status: "ok" }])
      expect(f.run([f.cursor()])).toMatchSnapshot("stuck cursor")
      expect(f.run([{ ...f.cursor(), value: null }])).toMatchSnapshot(
        "unconfirmed completion",
      )
    } finally {
      f.runner.dispose()
    }
  },
)

test("Coretime Broker checks track bounds, ordering, and keyed region validity", async () => {
  const f = await fixture(coretimeGenesis, broker)
  const { query } = await getTypedCodecs(coretime)
  const reservation = (length: number) =>
    f.row(
      f.key("Broker", "Reservations"),
      query.Broker.Reservations.value.enc(Array.from({ length }, () => [])),
    )
  const renewals = (cores: number[]) =>
    f.row(
      f.key("Broker", "AutoRenewals"),
      query.Broker.AutoRenewals.value.enc(
        cores.map((core) => ({ core, task: core + 5, next_renewal: 80 })),
      ),
    )
  const sale = (sold: number) =>
    f.row(
      f.key("Broker", "SaleInfo"),
      query.Broker.SaleInfo.value.enc({
        sale_start: 1,
        leadin_length: 4,
        end_price: 1n,
        region_begin: 30,
        region_end: 40,
        ideal_cores_sold: 10,
        cores_offered: 10,
        first_core: 0,
        sellout_price: undefined,
        cores_sold: sold,
        sale_index: 1,
      }),
    )
  const region = (
    core: number,
    begin: number,
    mask: `0x${string}`,
    end: number,
  ) =>
    f.row(
      f.key("Broker", "Regions", { core, begin, mask }),
      query.Broker.Regions.value.enc({
        end,
        owner: f.address(1),
        paid: undefined,
      }),
    )
  const allCores = "0xffffffffffffffffffff" as const
  const expired = region(1, 10, allCores, 10)
  const empty = region(2, 10, "0x00000000000000000000", 11)
  const sorted = Array.from({ length: 100 }, (_, i) => i)
  const ok = { kind: "evaluated", status: "ok" }
  try {
    expect(f.run([f.ready])).toEqual(Array(4).fill(ok))
    expect(
      f.run([
        reservation(51),
        renewals([...sorted, 100]),
        sale(11),
        expired,
        empty,
      ]),
    ).toMatchSnapshot("out-of-bounds reservations, renewals, sale and regions")
    const scans = f.runner.sdk.counters.prefixScans
    expect(
      f.run([
        reservation(50),
        renewals([2, 1]),
        sale(10),
        region(1, 10, allCores, 11),
        { ...empty, value: null },
      ]),
    ).toMatchSnapshot("misordered renewals")
    expect(f.run([renewals(sorted)])).toEqual(Array(4).fill(ok))
    expect(f.runner.sdk.counters.prefixScans).toBe(scans)
  } finally {
    f.runner.dispose()
  }
})

test("People asset holds distinguish nested reason variants", async () => {
  const { assetHolderAmounts, assetHolderReasons } =
    assetHolderChecks(peopleGenesis)
  const f = await fixture(peopleGenesis, {
    assetHolderAmounts,
    assetHolderReasons,
  })
  const { query } = await getTypedCodecs(people)
  const key = f.key(
    "AssetsHolder",
    "Holds",
    { parents: 0, interior: { type: "Here", value: undefined } },
    f.address(1),
  )
  const wrapped = {
    type: "Coinage",
    value: { type: "Wrapped", value: undefined },
  } as const
  const load = {
    type: "Coinage",
    value: { type: "LoadDeposit", value: undefined },
  } as const
  try {
    expect(
      f.run([
        f.ready,
        f.row(
          key,
          query.AssetsHolder.Holds.value.enc([
            { id: wrapped, amount: 1n },
            { id: load, amount: 2n },
          ]),
        ),
      ]),
    ).toEqual(Array(2).fill({ kind: "evaluated", status: "ok" }))
    expect(
      f.run([
        f.row(
          key,
          query.AssetsHolder.Holds.value.enc([
            { id: wrapped, amount: 1n },
            { id: wrapped, amount: 0n },
          ]),
        ),
      ]),
    ).toEqual(
      Array(2).fill({
        kind: "evaluated",
        status: "error",
        message: "Expected 0n, received 1n",
      }),
    )
    expect(f.run([f.row(key, null)])).toEqual(
      Array(2).fill({ kind: "evaluated", status: "ok" }),
    )
  } finally {
    f.runner.dispose()
  }
})

test("Asset Hub accounting checks update their findings from exact and incremental state", async () => {
  const { assetFreezerTotals: _, ...accounting } = assetAccounting
  const { assetHolderAmounts, assetHolderReasons } =
    assetHolderChecks(assetHubGenesis)
  const group = {
    ...accounting,
    assetHolderAmounts,
    assetHolderReasons,
  }
  const f = await fixture(assetHubGenesis, group)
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
  try {
    const count = Object.keys(group).length
    expect(f.run([f.ready])).toEqual(
      Array(count).fill({ kind: "evaluated", status: "ok" }),
    )
    const invalid = f.run(steps(false))
    expect(
      invalid.filter(
        (outcome) => outcome.kind === "evaluated" && outcome.status === "error",
      ),
    ).toHaveLength(count)
    const scans = f.runner.sdk.counters.prefixScans
    expect(f.run(steps(true))).toEqual(
      Array(count).fill({ kind: "evaluated", status: "ok" }),
    )
    expect(f.runner.sdk.counters.prefixScans).toBe(scans)
  } finally {
    f.runner.dispose()
  }
})

test.each([assetHubGenesis, peopleGenesis] as const)(
  "asset holder totals and accounts agree with a full comparison on %s",
  async (genesis) => {
    const { assetHolderTotals, assetHolderAccounts } =
      assetHolderChecks(genesis)
    const f = await fixture(genesis, { assetHolderTotals, assetHolderAccounts })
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
    try {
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
    } finally {
      f.runner.dispose()
    }
  },
)

test("Asset Hub freezer totals equal the maximum and clear with their records", async () => {
  const { assetFreezerTotals } = assetAccounting
  const f = await fixture(assetHubGenesis, { assetFreezerTotals })
  const { query } = await getTypedCodecs(assetHub)
  const account = f.address(1)
  const freezes = f.key("AssetsFreezer", "Freezes", 1, account)
  const total = f.key("AssetsFreezer", "FrozenBalances", 1, account)
  try {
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
  } finally {
    f.runner.dispose()
  }
})

test.each([assetHubGenesis, peopleGenesis] as const)(
  "asset conversion checks maintain LP membership and bounds on %s",
  async (genesis) => {
    const f = await fixture(genesis, { assetConversionPools })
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
    const ok = [{ kind: "evaluated", status: "ok" } as const]
    try {
      expect(f.run([f.ready])).toEqual(ok)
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
      ).toEqual(ok)
      const { projections } = f.runner.sdk.counters
      expect(f.run([next(8)])[0]).toMatchObject({
        kind: "evaluated",
        status: "error",
      })
      expect(f.runner.sdk.counters.projections).toBe(projections)
      expect(f.run([pool(0, 1, null), next(4)])).toEqual(ok)
      expect(f.run([pool(0, 2, null), next(null)])).toEqual(ok)
    } finally {
      f.runner.dispose()
    }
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
    const f = await fixture(genesis, { assetLedger })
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
    const ok = [{ kind: "evaluated", status: "ok" } as const]
    try {
      const children = [account, approval, metadata, reserves, ...heldRows]
      expect(f.run([f.ready])).toEqual(ok)
      expect(f.run(children)).toMatchSnapshot(
        "orphan account, approval, metadata, and reserves",
      )
      expect(f.run([asset(4n + held, 1, 1, 1)])).toEqual(ok)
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
      expect(f.run([asset(0n, 0, 0, 0, true)])).toEqual(ok)
      expect(f.run(children.map((row) => ({ ...row, value: null })))).toEqual(
        ok,
      )
      expect(f.run([asset(0n, 0, 0, 0)])).toEqual(ok)
    } finally {
      f.runner.dispose()
    }
  },
)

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
    const f = await fixture(assetHubGenesis, { ownership: layout.check })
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
    const ok = [{ kind: "evaluated", status: "ok" } as const]
    try {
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
      ).toEqual(ok)
      expect(
        f.run([
          row(layout.item, null, 1, 3),
          itemIndex(second, false),
          collection(0),
        ]),
      ).toEqual(ok)
    } finally {
      f.runner.dispose()
    }
  },
)

test("asset precompile indexes retain bidirectional matches below the allocator", async () => {
  const f = await fixture(assetHubGenesis, { assetPrecompileIndexes })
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
  const ok = [{ kind: "evaluated", status: "ok" } as const]
  try {
    expect(f.run([f.ready])).toEqual(ok)
    expect(f.run([forward(0, 0), reverse(1, 0)])).toMatchSnapshot(
      "mismatched indexes with a missing allocator",
    )
    expect(f.run([reverse(1, null), reverse(0, 0), next(1)])).toEqual(ok)
    expect(f.run([forward(4, 1), reverse(1, 4), next(5)])).toEqual(ok)
    const { projections } = f.runner.sdk.counters
    expect(f.run([next(4)])[0]).toMatchObject({
      kind: "evaluated",
      status: "error",
    })
    expect(f.runner.sdk.counters.projections).toBe(projections)
    expect(f.run([forward(4, null), reverse(1, null), next(1)])).toEqual(ok)
    expect(f.run([forward(0, null), reverse(0, null), next(null)])).toEqual(ok)
  } finally {
    f.runner.dispose()
  }
})

test("vesting joins schedules to locks at the pinned relay clock", async () => {
  const f = await fixture(assetHubGenesis, vesting)
  const { query } = await getTypedCodecs(assetHub)
  const account = f.address(1)
  const runtime: RuntimeContext = {
    ...f.runtime,
    installed: {
      ...f.runtime.installed,
      codeHash:
        "0x5b3096591215e8965fcd3a1b20ebe4d982443dcc6262021bd597cdd84d4bd136",
    },
  }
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
  const statuses = (rows: StorageChange[], at = runtime) =>
    f
      .run(rows, at)
      .map((outcome) =>
        outcome.kind === "evaluated" ? outcome.status : outcome.kind,
      )
  try {
    expect(statuses([f.ready], f.runtime)).toEqual(["unsupported", "ok"])
    expect(statuses([schedules([schedule]), lastRelay(9), lock(11n)])).toEqual([
      "error",
      "ok",
    ])
    expect(statuses([lock(12n)])).toEqual(["ok", "ok"])
    expect(statuses([validation(13), lock(6n)])).toEqual(["ok", "ok"])
    expect(statuses([lastRelay(16), validation(12)])).toEqual(["error", "ok"])
    expect(statuses([{ ...validation(12), value: null }, lock(0n)])).toEqual([
      "ok",
      "ok",
    ])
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
  } finally {
    f.runner.dispose()
  }
})

test("Alliance checks reconcile roles, retirement notices, active proposals and votes", async () => {
  const f = await fixture(collectivesGenesis, {
    allianceMembership: alliance.allianceMembership,
    allianceMotionMembership: alliance.allianceMotionMembership,
    allianceMotionProposals: alliance.allianceMotionProposals,
  })
  const { query } = await getTypedCodecs(collectives)
  const first = f.address(1)
  const second = f.address(2)
  const third = f.address(3)
  const hash = `0x${"ab".repeat(32)}` as const
  const row = (
    pallet: string,
    entry: string,
    value: Uint8Array | null,
    ...args: unknown[]
  ) => f.row(f.key(pallet, entry, ...args), value)
  const role = (type: "Fellow" | "Ally" | "Retiring", members: string[]) =>
    row("Alliance", "Members", query.Alliance.Members.value.enc(members), {
      type,
      value: undefined,
    })
  const deposit = row(
    "Alliance",
    "DepositOf",
    query.Alliance.DepositOf.value.enc(12n),
    third,
  )
  const retiring = row(
    "Alliance",
    "RetiringMembers",
    query.Alliance.RetiringMembers.value.enc(10),
    third,
  )
  const motionMembers = (members: string[]) =>
    row(
      "AllianceMotion",
      "Members",
      query.AllianceMotion.Members.value.enc(members),
    )
  const prime = (account: string) =>
    row(
      "AllianceMotion",
      "Prime",
      query.AllianceMotion.Prime.value.enc(account),
    )
  const proposals = (hashes: (typeof hash)[]) =>
    row(
      "AllianceMotion",
      "Proposals",
      query.AllianceMotion.Proposals.value.enc(hashes),
    )
  const proposal = row(
    "AllianceMotion",
    "ProposalOf",
    query.AllianceMotion.ProposalOf.value.enc({
      type: "System",
      value: { type: "remark", value: { remark: new Uint8Array() } },
    }),
    hash,
  )
  const votes = (ayes: string[], nays: string[]) =>
    row(
      "AllianceMotion",
      "Voting",
      query.AllianceMotion.Voting.value.enc({
        ayes,
        nays,
        index: 0,
        threshold: 1,
        end: 10,
      }),
      hash,
    )
  const ok = Array(3).fill({ kind: "evaluated", status: "ok" })
  try {
    expect(f.run([f.ready])).toEqual(ok)
    expect(
      f.run([
        role("Fellow", [second, first]),
        role("Ally", [first]),
        deposit,
        retiring,
        motionMembers([second, first]),
        prime(third),
        proposals([hash, hash]),
        proposal,
        votes([first, first], [first]),
      ]),
    ).toMatchSnapshot("invalid membership, proposals and votes")
    expect(
      f.run([
        role("Fellow", [second]),
        role("Ally", [first]),
        role("Retiring", [third]),
        motionMembers([first, first, second]),
        prime(first),
        proposals([hash]),
        votes([first], [second]),
      ]),
    ).toEqual(ok)
    expect(f.run([{ ...proposal, value: null }])[2]).toMatchObject({
      kind: "evaluated",
      status: "error",
    })
    expect(f.run([proposals([]), { ...votes([], []), value: null }])).toEqual(
      ok,
    )
  } finally {
    f.runner.dispose()
  }
})

test.each([
  [assetHubGenesis, assetHub, assetHubScheduler],
  [collectivesGenesis, collectives, collectivesScheduler],
] as const)(
  "scheduler tracks named tasks and live retry slots on %s",
  async (genesis, descriptor, scheduler) => {
    const f = await fixture(genesis, { scheduler })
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
    const ok = [{ kind: "evaluated", status: "ok" } as const]
    try {
      expect(f.run([f.ready])).toEqual(ok)
      expect(
        f.run([agenda(name), lookup(0), retry(1, 3), retry(0, 1)]),
      ).toMatchSnapshot("stale name and invalid retry rows")
      expect(
        f.run([lookup(1), retry(1, 2), { ...retry(0, 1), value: null }]),
      ).toEqual(ok)
      expect(f.run([agenda(undefined), { ...lookup(1), value: null }])).toEqual(
        ok,
      )
      expect(f.run([{ ...agenda(undefined), value: null }])[0]).toMatchObject({
        kind: "evaluated",
        status: "error",
      })
      expect(f.run([{ ...retry(1, 2), value: null }])).toEqual(ok)
    } finally {
      f.runner.dispose()
    }
  },
)

const abcHash =
  "0xbddd813c634239723171ef3fee98579b94964e3bb1cb3e427262c8c068d52319"

test.each([relayGenesis, assetHubGenesis, collectivesGenesis] as const)(
  "preimage verification hashes the decoded bytes and resolves known-length requests on %s",
  async (genesis) => {
    const f = await fixture(genesis, { preimageIntegrity })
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
    const ok = [{ kind: "evaluated", status: "ok" } as const]
    try {
      expect(f.run([f.ready, request(undefined)])).toEqual(ok)
      expect(f.run([request(3)])).toMatchSnapshot("requested bytes are absent")
      expect(f.run([bytes("xyz"), bytes("abc", 4)])).toMatchSnapshot(
        "wrong content hash and length",
      )
      expect(f.run([bytes("abc"), bytes(null, 4)])).toEqual(ok)
      const before = f.runner.sdk.counters
      expect(f.run([request(undefined)])).toEqual(ok)
      expect(f.runner.sdk.counters.projections - before.projections).toBe(1)
      expect(f.run([bytes(null)])).toEqual(ok)
      expect(f.runner.sdk.counters.prefixScans).toBe(before.prefixScans)
    } finally {
      f.runner.dispose()
    }
  },
)

test.each([relayGenesis, assetHubGenesis] as const)(
  "whitelist checks positive migrated and unmigrated preimage requests on %s",
  async (genesis) => {
    const f = await fixture(genesis, { whitelistPreimageRequests })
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
    const ok = [{ kind: "evaluated", status: "ok" } as const]
    try {
      expect(f.run([f.ready, call])).toMatchSnapshot(
        "whitelisted hash with no request",
      )
      expect(f.run([unmigrated])).toEqual(ok)
      expect(f.run([{ ...unmigrated, value: null }, current(1)])).toEqual(ok)
      expect(f.run([current(0)])[0]).toMatchObject({
        kind: "evaluated",
        status: "error",
      })
      expect(f.run([{ ...call, value: null }])).toEqual(ok)
    } finally {
      f.runner.dispose()
    }
  },
)

test("relay MMR peaks match a straightforward postorder append simulation", async () => {
  const f = await fixture(relayGenesis, {
    mmrPeakPositions: relayMmr.mmrPeakPositions,
  })
  const {
    query: { Mmr },
  } = await getTypedCodecs(relay)
  const leafCount = (leaves: number) =>
    f.row(
      f.key("Mmr", "NumberOfLeaves"),
      Mmr.NumberOfLeaves.value.enc(BigInt(leaves)),
    )
  const node = (position: bigint, present: boolean) =>
    f.row(
      f.key("Mmr", "Nodes", position),
      present ? Mmr.Nodes.value.enc(relayGenesis) : null,
    )
  const ok = [{ kind: "evaluated", status: "ok" } as const]
  let next = 0n
  let former: bigint[] = []
  const stack: { position: bigint; height: number }[] = []
  try {
    expect(f.run([f.ready])).toEqual(ok)
    for (let leaves = 1; leaves <= 24; leaves++) {
      let root = { position: next++, height: 0 }
      while (stack.at(-1)?.height === root.height) {
        stack.pop()
        root = { position: next++, height: root.height + 1 }
      }
      stack.push(root)
      const positions = stack.map(({ position }) => position)
      const removed = former.filter((position) => !positions.includes(position))
      expect(
        f.run([
          leafCount(leaves),
          ...removed.map((position) => node(position, false)),
          ...positions.map((position) => node(position, true)),
        ]),
      ).toEqual(ok)
      former = positions
    }
    expect(f.run([node(1n, true)])).toMatchSnapshot("unexpected non-peak node")
    expect(f.run([node(1n, false)])).toEqual(ok)
  } finally {
    f.runner.dispose()
  }
})

test("relay BEEFY checks start at the configured genesis block", async () => {
  const { beefySetSessions, beefyMmrAuthoritySets } = relayMmr
  const f = await fixture(relayGenesis, {
    beefySetSessions,
    beefyMmrAuthoritySets,
  })
  const { query } = await getTypedCodecs(relay)
  const genesis = f.row(
    f.key("Beefy", "GenesisBlock"),
    Uint8Array.of(1, 10, 0, 0, 0), // Some(10u32)
  )
  const height = (value: number) =>
    f.row(f.key("System", "Number"), query.System.Number.value.enc(value))
  const session = (id: bigint, number: number | null) =>
    f.row(
      f.key("Beefy", "SetIdSession", id),
      number === null ? null : query.Beefy.SetIdSession.value.enc(number),
    )
  const commitments = (followingId: bigint, followingLength: number) =>
    (["BeefyAuthorities", "BeefyNextAuthorities"] as const).map(
      (entry, index) =>
        f.row(
          f.key("BeefyMmrLeaf", entry),
          query.BeefyMmrLeaf[entry].value.enc({
            id: index === 0 ? 7n : followingId,
            len: index === 0 ? 1 : followingLength,
            keyset_commitment: relayGenesis,
          }),
        ),
    )
  const current = f.row(
    f.key("Beefy", "ValidatorSetId"),
    query.Beefy.ValidatorSetId.value.enc(7n),
  )
  const ok = Array(2).fill({ kind: "evaluated", status: "ok" })
  try {
    expect(f.run([f.ready, genesis, height(9)])).toEqual(ok)
    expect(
      f.run([height(10), current, session(8n, 1), ...commitments(9n, 0)]),
    ).toMatchSnapshot(
      "missing active session, future session, and invalid commitments",
    )
    expect(
      f.run([session(7n, 1), session(8n, null), ...commitments(8n, 1)]),
    ).toEqual(ok)
  } finally {
    f.runner.dispose()
  }
})

test.each([
  ["FellowshipCollective", fellowshipRanks],
  ["AmbassadorCollective", ambassadorRanks],
  ["SecretaryCollective", secretaryRanks],
] as const)(
  "collective rank counts and both index directions agree for %s",
  async (pallet, ranked) => {
    const f = await fixture(collectivesGenesis, { ranked })
    const { query } = await getTypedCodecs(collectives)
    const first = f.address(1)
    const second = f.address(2)
    const row = (entry: string, value: Uint8Array | null, ...args: unknown[]) =>
      f.row(f.key(pallet, entry, ...args), value)
    const member = (account: string, rank: number) =>
      row("Members", query[pallet].Members.value.enc(rank), account)
    const count = (rank: number, value: number | null) =>
      row(
        "MemberCount",
        value === null ? null : query[pallet].MemberCount.value.enc(value),
        rank,
      )
    const index = (rank: number, slot: number, account: string) => [
      row("IdToIndex", query[pallet].IdToIndex.value.enc(slot), rank, account),
      row("IndexToId", query[pallet].IndexToId.value.enc(account), rank, slot),
    ]
    const ok = [{ kind: "evaluated", status: "ok" } as const]
    try {
      expect(f.run([f.ready])).toEqual(ok)
      expect(
        f.run([
          member(first, 2),
          member(second, 0),
          count(0, 2),
          ...index(0, 1, first),
        ]),
      ).toMatchSnapshot("unindexed member and absent cumulative rank counts")
      expect(
        f.run([
          count(1, 1),
          count(2, 1),
          ...index(0, 0, second),
          ...index(1, 0, first),
          ...index(2, 0, first),
        ]),
      ).toEqual(ok)
      expect(f.run([count(0, 1), ...index(1, 1, second)])).toMatchSnapshot(
        "incorrect count and index above member rank",
      )
      const removed = index(1, 1, second).map((row) => ({
        ...row,
        value: null,
      }))
      expect(f.run([count(0, 2), ...removed])).toEqual(ok)
      const reduced = index(2, 0, first).map((row) => ({ ...row, value: null }))
      expect(f.run([member(first, 1), count(2, 0), ...reduced])).toEqual(ok)
      expect(f.run([count(2, null)])).toEqual(ok)
    } finally {
      f.runner.dispose()
    }
  },
)

test("conviction voting checks reject misordered votes, self-delegation and repeated locks", async () => {
  const f = await fixture(assetHubGenesis, convictionVoting)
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
  const ok = Array(2).fill({ kind: "evaluated", status: "ok" })
  try {
    expect(f.run([f.ready])).toEqual(ok)
    expect(
      f.run([casting([8, 8, 7]), delegating(second), locks([1, 1])]),
    ).toMatchSnapshot(
      "duplicate and unordered votes, self-delegation, and duplicate classes",
    )
    expect(f.run([casting([7, 8]), delegating(first), locks([1, 2])])).toEqual(
      ok,
    )
    expect(
      f.run([
        { ...casting([]), value: null },
        { ...delegating(first), value: null },
        { ...locks([]), value: null },
      ]),
    ).toEqual(ok)
  } finally {
    f.runner.dispose()
  }
})

test.each([
  ["FellowshipCore", membersAndSalary.fellowshipCoreMembers],
  ["AmbassadorCore", membersAndSalary.ambassadorCoreMembers],
] as const)(
  "core members reconcile evidence and block clocks in %s",
  async (pallet, check) => {
    const f = await fixture(collectivesGenesis, { check })
    const { query } = await getTypedCodecs(collectives)
    const id = f.address(1)
    const runtime: RuntimeContext = {
      ...f.runtime,
      installed: {
        ...f.runtime.installed,
        codeHash:
          "0x94c5f0bab639b97b5b06a59bab8402309634a1d9a033f78fe29ad2c3cdaa0332",
      },
    }
    const run = (rows: StorageChange[]) => f.run(rows, runtime)
    const localHeight = f.row(
      f.key("System", "Number"),
      query.System.Number.value.enc(500),
    )
    const height = (number: number) =>
      f.row(
        f.key("ParachainSystem", "LastRelayChainBlockNumber"),
        query.ParachainSystem.LastRelayChainBlockNumber.value.enc(number),
      )
    const validation = f.row(
      f.key("ParachainSystem", "ValidationData"),
      query.ParachainSystem.ValidationData.value.enc({
        parent_head: new Uint8Array(),
        relay_parent_number: 11,
        relay_parent_storage_root: relayGenesis,
        max_pov_size: 0,
      }),
    )
    const member = (last_proof: number, last_promotion: number) =>
      f.row(
        f.key(pallet, "Member", id),
        query[pallet].Member.value.enc({
          last_proof,
          last_promotion,
          is_active: true,
        }),
      )
    const evidence = f.row(
      f.key(pallet, "MemberEvidence", id),
      query[pallet].MemberEvidence.value.enc([
        { type: "Retention", value: undefined },
        new Uint8Array(),
      ]),
    )
    const ok = [{ kind: "evaluated", status: "ok" } as const]
    try {
      expect(f.run([f.ready])[0]).toMatchObject({ kind: "unsupported" })
      expect(run([height(10), localHeight, evidence])).toMatchSnapshot(
        "evidence without a member",
      )
      expect(run([member(9, 11)])).toMatchSnapshot(
        "promotion after the current block",
      )
      const { projections } = f.runner.sdk.counters
      expect(run([validation])).toEqual(ok)
      expect(f.runner.sdk.counters.projections).toBe(projections)
      expect(run([member(12, 10)])[0]).toMatchObject({
        kind: "evaluated",
        status: "error",
      })
      expect(
        run([
          { ...member(0, 0), value: null },
          { ...evidence, value: null },
        ]),
      ).toEqual(ok)
    } finally {
      f.runner.dispose()
    }
  },
)

test.each([
  ["FellowshipSalary", membersAndSalary.fellowshipSalaryCycle],
  ["AmbassadorSalary", membersAndSalary.ambassadorSalaryCycle],
  ["SecretarySalary", membersAndSalary.secretarySalaryCycle],
] as const)(
  "salary checks claimant cycles and the payout budget in %s",
  async (pallet, check) => {
    const f = await fixture(collectivesGenesis, { check })
    const { query } = await getTypedCodecs(collectives)
    const registration = new StorageCodecs().u32Constant(
      f.runtime.installed,
      pallet,
      "RegistrationPeriod",
    )
    const height = (number: number) =>
      f.row(f.key("System", "Number"), query.System.Number.value.enc(number))
    const claimant = (last_active: number) =>
      f.row(
        f.key(pallet, "Claimant", f.address(1)),
        query[pallet].Claimant.value.enc({
          last_active,
          status: { type: "Nothing", value: undefined },
        }),
      )
    const cycle = (cycle_index: number, total_unregistered_paid: bigint) =>
      f.row(
        f.key(pallet, "Status"),
        query[pallet].Status.value.enc({
          cycle_index,
          cycle_start: 100,
          budget: 9n,
          total_registrations: 0n,
          total_unregistered_paid,
        }),
      )
    const payout = 100 + registration
    const ok = [{ kind: "evaluated", status: "ok" } as const]
    try {
      expect(f.run([f.ready])).toEqual(ok)
      expect(f.run([claimant(1)])).toMatchSnapshot(
        "registered claimant without cycle",
      )
      expect(f.run([height(payout - 1), cycle(1, 10n)])).toEqual(ok)
      const { projections } = f.runner.sdk.counters
      expect(f.run([height(payout)])).toMatchSnapshot("payout above budget")
      expect(f.runner.sdk.counters.projections).toBe(projections)
      expect(f.run([cycle(1, 9n)])).toEqual(ok)
      expect(f.run([claimant(2)])[0]).toMatchObject({
        kind: "evaluated",
        status: "error",
      })
      expect(f.run([{ ...claimant(2), value: null }])).toEqual(ok)
    } finally {
      f.runner.dispose()
    }
  },
)

test("identity checks reconcile sub-accounts and username owners through changes", async () => {
  const f = await fixture(peopleGenesis, identity)
  const { query } = await getTypedCodecs(people)
  const { Identity } = query
  const [parent, child, other] = [f.address(1), f.address(2), f.address(3)]
  const name = new Uint8Array([0x61])
  const data = { type: "None", value: undefined } as const
  const provider = { type: "Allocation", value: undefined } as const
  const superOf = f.row(
    f.key("Identity", "SuperOf", child),
    Identity.SuperOf.value.enc([parent, data]),
  )
  const subsOf = (accounts: string[]) =>
    f.row(
      f.key("Identity", "SubsOf", parent),
      Identity.SubsOf.value.enc([0n, accounts]),
    )
  const assignment = f.row(
    f.key("Identity", "UsernameInfoOf", name),
    Identity.UsernameInfoOf.value.enc({ owner: parent, provider }),
  )
  const pending = f.row(
    f.key("Identity", "PendingUsernames", name),
    Identity.PendingUsernames.value.enc([parent, 5, provider]),
  )
  const unbinding = f.row(
    f.key("Identity", "UnbindingUsernames", name),
    Identity.UnbindingUsernames.value.enc(7),
  )
  const primary = (account: string) =>
    f.row(
      f.key("Identity", "UsernameOf", account),
      Identity.UsernameOf.value.enc(name),
    )
  const remove = (row: StorageChange): StorageChange => ({
    ...row,
    value: null,
  })
  const ok = { kind: "evaluated", status: "ok" } as const
  try {
    expect(f.run([f.ready, pending])).toEqual([ok, ok, ok])
    expect(f.run([superOf, unbinding, primary(other)])).toMatchSnapshot(
      "missing reverse sub-account and username assignments",
    )
    expect(f.run([assignment, subsOf([child, other])])).toMatchSnapshot(
      "wrong sub-account parent and pending username with wrong primary owner",
    )
    expect(
      f.run([
        subsOf([child, child]),
        remove(pending),
        remove(primary(other)),
        primary(parent),
      ]),
    ).toEqual([ok, ok, ok])
    expect(f.run([remove(superOf)])[1]).toMatchSnapshot(
      "missing sub-account parent",
    )
    expect(
      f.run([
        remove(subsOf([child])),
        remove(assignment),
        remove(unbinding),
        remove(primary(parent)),
      ]),
    ).toEqual([ok, ok, ok])
  } finally {
    f.runner.dispose()
  }
})

test("identity judgements require strictly increasing registrar indices", async () => {
  const f = await fixture(peopleGenesis, {
    identityJudgementOrder: identity.identityJudgementOrder,
  })
  const { query } = await getTypedCodecs(people)
  const { IdentityOf } = query.Identity
  const data = { type: "None", value: undefined } as const
  const registration = (registrars: number[]) =>
    f.row(
      f.key("Identity", "IdentityOf", f.address(1)),
      IdentityOf.value.enc({
        judgements: registrars.map((index) => [
          index,
          { type: "KnownGood", value: undefined },
        ]),
        deposit: 0n,
        info: {
          display: data,
          legal: data,
          web: data,
          matrix: data,
          email: data,
          pgp_fingerprint: undefined,
          image: data,
          twitter: data,
          github: data,
          discord: data,
        },
      }),
    )
  const ok = { kind: "evaluated", status: "ok" } as const
  try {
    expect(f.run([f.ready, registration([2, 5])])).toEqual([ok])
    expect(f.run([registration([5, 2])])).toMatchSnapshot("unsorted judgements")
    expect(f.run([registration([5, 5])])).toMatchSnapshot("duplicate registrar")
    expect(f.run([{ ...registration([]), value: null }])).toEqual([ok])
  } finally {
    f.runner.dispose()
  }
})

test("relay history checks follow report and session index changes", async () => {
  const f = await fixture(relayGenesis, relayHistory)
  const { query } = await getTypedCodecs(relay)
  const { Historical, Grandpa, Offences } = query
  const index = f.row(
    f.key(
      "Offences",
      "ConcurrentReportsIndex",
      `0x${"11".repeat(16)}`,
      new Uint8Array(),
    ),
    Offences.ConcurrentReportsIndex.value.enc([relayGenesis]),
  )
  const report = f.row(
    f.key("Offences", "Reports", relayGenesis),
    Offences.Reports.value.enc({
      offender: [f.address(1), { total: 0n, own: 0n, others: [] }],
      reporters: [],
    }),
  )
  const historical = (id: number) =>
    f.row(
      f.key("Historical", "HistoricalSessions", id),
      Historical.HistoricalSessions.value.enc([relayGenesis, 1]),
    )
  const range = f.row(
    f.key("Historical", "StoredRange"),
    Historical.StoredRange.value.enc([5, 7]),
  )
  const setId = (id: bigint) =>
    f.row(f.key("Grandpa", "CurrentSetId"), Grandpa.CurrentSetId.value.enc(id))
  const setSession = (id: bigint) =>
    f.row(
      f.key("Grandpa", "SetIdSession", id),
      Grandpa.SetIdSession.value.enc(3),
    )
  const remove = (row: StorageChange): StorageChange => ({
    ...row,
    value: null,
  })
  const ok = Array(4).fill({ kind: "evaluated", status: "ok" })
  try {
    expect(f.run([f.ready])).toEqual(ok)
    expect(
      f.run([index, historical(5), setId(2n), setSession(3n)]),
    ).toMatchSnapshot(
      "missing report and range with inconsistent GRANDPA sessions",
    )
    expect(f.run([report, range, historical(6), setId(3n)])).toEqual(ok)
    expect(f.run([historical(7)])[1]).toMatchSnapshot(
      "exclusive upper endpoint",
    )
    expect(f.run([remove(historical(7))])).toEqual(ok)
    expect(
      f.run([remove(report), remove(range), remove(setSession(3n))]),
    ).toMatchSnapshot("referenced rows removed")
    expect(
      f.run([
        remove(index),
        remove(historical(5)),
        remove(historical(6)),
        setSession(3n),
      ]),
    ).toEqual(ok)
  } finally {
    f.runner.dispose()
  }
})

test("relay parachain validator indices use the full validator set of the matching session", async () => {
  const f = await fixture(relayGenesis, {
    parachainValidatorIndices: relayHistory.parachainValidatorIndices,
  })
  const { query } = await getTypedCodecs(relay)
  const paraSession = f.row(
    f.key("ParasShared", "CurrentSessionIndex"),
    query.ParasShared.CurrentSessionIndex.value.enc(3),
  )
  const session = f.row(
    f.key("Session", "CurrentIndex"),
    query.Session.CurrentIndex.value.enc(3),
  )
  const validators = f.row(
    f.key("Session", "Validators"),
    query.Session.Validators.value.enc([
      f.address(1),
      f.address(2),
      f.address(3),
    ]),
  )
  const indices = (active: number[]) =>
    f.row(
      f.key("ParasShared", "ActiveValidatorIndices"),
      query.ParasShared.ActiveValidatorIndices.value.enc(active),
    )
  const ok = [{ kind: "evaluated", status: "ok" } as const]
  try {
    expect(
      f.run([f.ready, validators, indices([2, 3, 2]), paraSession]),
    ).toEqual(ok)
    expect(f.run([session])).toMatchSnapshot("duplicate and out of bounds")
    expect(f.run([indices([2])])).toEqual(ok)
  } finally {
    f.runner.dispose()
  }
})

test.each([
  ["Treasury", assetHubGenesis, assetHubTreasury],
  ["FellowshipTreasury", collectivesGenesis, fellowshipTreasury],
  ["AmbassadorTreasury", collectivesGenesis, ambassadorTreasury],
] as const)(
  "treasury checks verify payout windows, allocated IDs and proposals in %s",
  async (pallet, genesis, check) => {
    const f = await fixture(genesis, { check })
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
    const ok = [{ kind: "evaluated", status: "ok" } as const]
    try {
      expect(f.run([f.ready])).toEqual(ok)
      expect(
        f.run([counter(8), spend(4, 11), spend(8, 10), approved]),
      ).toMatchSnapshot(
        "unallocated spend ID without a payout window and orphaned approval",
      )
      expect(f.run([counter(9), spend(8, 11), proposal])).toEqual(ok)
      expect(f.run([counter(7), { ...spend(8, 11), value: null }])).toEqual(ok)
      expect(f.run([{ ...counter(7), value: null }])[0]).toMatchObject({
        kind: "evaluated",
        status: "error",
      })
    } finally {
      f.runner.dispose()
    }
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
    const f = await fixture(genesis, parachainMessaging)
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
    const remove = (row: StorageChange): StorageChange => ({
      ...row,
      value: null,
    })
    const ok = Array(3).fill({ kind: "evaluated", status: "ok" })
    try {
      expect(f.run([f.ready])).toEqual(ok)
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
      ).toMatchSnapshot(
        "matching page count with a gap and an out-of-range page",
      )
      expect(f.run([page(10, 8), remove(page(10, 9))])).toEqual(ok)
      expect(
        f.run([
          status(channel(10, 8, 9)),
          remove(page(10, 7)),
          remove(page(20, 8)),
        ]),
      ).toEqual(ok)
      expect(
        f.run([
          remove(segment),
          remove(tracker(11, 10)),
          remove(status()),
          remove(page(10, 8)),
        ]),
      ).toEqual(ok)
    } finally {
      f.runner.dispose()
    }
  },
)

test.each([
  [assetHubGenesis, parachainMessageQueue],
  [relayGenesis, relayMessageQueue],
] as const)(
  "message queue reconciles ready rings and all retained messages on %s",
  async (genesis, check) => {
    const f = await fixture(genesis, { check })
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
    const remove = (row: StorageChange): StorageChange => ({
      ...row,
      value: null,
    })
    const ok = [{ kind: "evaluated", status: "ok" } as const]
    try {
      expect(f.run([f.ready])).toEqual(ok)
      expect(f.run([head])).toMatchSnapshot("head without a ready book")
      const first = book(1, 6, 2, 2, 2)
      const second = book(2, 1, 1)
      const overweight = page(1, 2, 4)
      expect(
        f.run([first, second, page(1, 4, 2), overweight, page(2, 4, 1)]),
      ).toEqual(ok)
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
      expect(f.run([overweight])).toEqual(ok)
      expect(
        f.run([
          remove(head),
          remove(first),
          remove(second),
          remove(page(1, 4, 2)),
          remove(overweight),
          remove(page(2, 4, 1)),
        ]),
      ).toEqual(ok)
    } finally {
      f.runner.dispose()
    }
  },
)

test.each([
  [
    assetHubGenesis,
    "PolkadotXcm",
    parachainXcm,
    "0x5b3096591215e8965fcd3a1b20ebe4d982443dcc6262021bd597cdd84d4bd136",
  ],
  [
    relayGenesis,
    "XcmPallet",
    relayXcm,
    "0xc39acd52d281ad84224d45c78da39901dd37f2f80a9c2b85b03d0e902c6b762b",
  ],
] as const)(
  "XCM checks honor allocator saturation and defer during key migrations on %s",
  async (genesis, pallet, checks, codeHash) => {
    const f = await fixture(genesis, checks)
    const xcm =
      pallet === "XcmPallet"
        ? (await getTypedCodecs(relay)).query.XcmPallet
        : (await getTypedCodecs(assetHub)).query.PolkadotXcm
    const runtime = {
      ...f.runtime,
      installed: { ...f.runtime.installed, codeHash },
    }
    const run = (rows: StorageChange[]) => f.run(rows, runtime)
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
    const remove = (row: StorageChange): StorageChange => ({
      ...row,
      value: null,
    })
    const ok = Array(3).fill({ kind: "evaluated", status: "ok" })
    try {
      expect(f.run([f.ready])[2]).toMatchObject({ kind: "unsupported" })
      expect(
        run([
          counter(3n),
          queryRow(3n),
          trap(0),
          supported(4),
          notifier,
          target,
        ]),
      ).toMatchSnapshot("unallocated ID, empty trap and stale version keys")
      expect(run([counter(4n), trap(1), migration])[2]).toMatchObject({
        kind: "deferred",
        migrationId: "xcm-version-migration",
      })
      const max = 2n ** 64n - 1n
      expect(
        run([
          counter(max),
          queryRow(max),
          remove(supported(4)),
          remove(notifier),
          remove(target),
          supported(5),
          remove(migration),
        ]),
      ).toEqual(ok)
      expect(
        run([remove(queryRow(max)), counter(4n), remove(trap(1))]),
      ).toEqual(ok)
    } finally {
      f.runner.dispose()
    }
  },
)

test.each([
  [
    assetHubGenesis,
    "0x5b3096591215e8965fcd3a1b20ebe4d982443dcc6262021bd597cdd84d4bd136",
  ],
  [
    collectivesGenesis,
    "0x94c5f0bab639b97b5b06a59bab8402309634a1d9a033f78fe29ad2c3cdaa0332",
  ],
  [
    coretimeGenesis,
    "0xb6bfe3e544de019e7a5abea2c4e9aefe62552ca188846653969a53aa46ab8dd1",
  ],
  [
    peopleGenesis,
    "0x6f96c88d96d805c540ead12493eb85e69390050f146b784eb694efbf6b9828e3",
  ],
  [
    relayGenesis,
    "0xc39acd52d281ad84224d45c78da39901dd37f2f80a9c2b85b03d0e902c6b762b",
  ],
] as const)(
  "XCM pins the reviewed code hash for %s",
  async (genesis, codeHash) => {
    const xcm = genesis === relayGenesis ? relayXcm : parachainXcm
    const f = await fixture(genesis, { xcmVersionKeys: xcm.xcmVersionKeys })
    const current = (codeHash: Hex): RuntimeContext => ({
      ...f.runtime,
      installed: { ...f.runtime.installed, codeHash },
    })
    const foreignHash =
      genesis === relayGenesis
        ? "0x5b3096591215e8965fcd3a1b20ebe4d982443dcc6262021bd597cdd84d4bd136"
        : "0xc39acd52d281ad84224d45c78da39901dd37f2f80a9c2b85b03d0e902c6b762b"
    const ok = [{ kind: "evaluated", status: "ok" } as const]
    try {
      expect(f.run([f.ready], current(codeHash))).toEqual(ok)
      expect(f.run([], current(foreignHash))[0]?.kind).toBe("unsupported")
      expect(f.run([], current(codeHash))).toEqual(ok)
    } finally {
      f.runner.dispose()
    }
  },
)

test("XCM aliases and bridge fees enforce the reviewed parachain runtime bounds", async () => {
  const f = await fixture(assetHubGenesis, {
    xcmAuthorizedAliases,
    xcmBridgeFeeFactor,
  })
  const { query } = await getTypedCodecs(assetHub)
  const runtime: RuntimeContext = {
    ...f.runtime,
    installed: {
      ...f.runtime.installed,
      codeHash:
        "0x5b3096591215e8965fcd3a1b20ebe4d982443dcc6262021bd597cdd84d4bd136",
    },
  }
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
  const ok = Array(2).fill({ kind: "evaluated", status: "ok" })
  try {
    expect(f.run([f.ready], runtime)).toEqual(ok)
    expect(f.run([aliases(11), fee(minimum - 1n)], runtime)).toMatchSnapshot(
      "above the alias bound and below the bridge fee minimum",
    )
    expect(f.run([aliases(10), fee(minimum)], runtime)).toEqual(ok)
  } finally {
    f.runner.dispose()
  }
})

test("relay parachain registration reconciles live rows, code references and manager reserves", async () => {
  const f = await fixture(relayGenesis, relayParas)
  const runtime: RuntimeContext = {
    ...f.runtime,
    installed: {
      ...f.runtime.installed,
      codeHash:
        "0xc39acd52d281ad84224d45c78da39901dd37f2f80a9c2b85b03d0e902c6b762b",
    },
  }
  const run = (rows: StorageChange[]) => f.run(rows, runtime)
  const { query } = await getTypedCodecs(relay)
  const { Paras, Registrar } = query
  const manager = f.address(1)
  const deposit = (id: number, amount: bigint) =>
    f.row(
      f.key("Registrar", "Paras", id),
      Registrar.Paras.value.enc({
        manager,
        deposit: amount,
        locked: undefined,
      }),
    )
  const list = (...ids: number[]) =>
    f.row(f.key("Paras", "Parachains"), Paras.Parachains.value.enc(ids))
  const lifecycle = (id: number, type: "Parachain" | "OffboardingParachain") =>
    f.row(
      f.key("Paras", "ParaLifecycles", id),
      Paras.ParaLifecycles.value.enc({ type, value: undefined }),
    )
  const head = f.row(
    f.key("Paras", "Heads", 1),
    Paras.Heads.value.enc(new Uint8Array([1])),
  )
  const current = f.row(
    f.key("Paras", "CurrentCodeHash", 1),
    Paras.CurrentCodeHash.value.enc(relayGenesis),
  )
  const old = f.row(
    f.key("Paras", "PastCodeHash", [2, 5]),
    Paras.PastCodeHash.value.enc(assetHubGenesis),
  )
  const future = f.row(
    f.key("Paras", "FutureCodeHash", 1),
    Paras.FutureCodeHash.value.enc(assetHubGenesis),
  )
  const wasm = (hash: Hex) =>
    f.row(
      f.key("Paras", "CodeByHash", hash),
      Paras.CodeByHash.value.enc(new Uint8Array([0])),
    )
  const votes = (...hashes: Hex[]) =>
    f.row(
      f.key("Paras", "PvfActiveVoteList"),
      Paras.PvfActiveVoteList.value.enc(hashes),
    )
  const vote = f.row(
    f.key("Paras", "PvfActiveVoteMap", assetHubGenesis),
    Paras.PvfActiveVoteMap.value.enc({
      votes_accept: [],
      votes_reject: [],
      age: 0,
      created_at: 0,
      causes: [],
    }),
  )
  const remove = (row: StorageChange): StorageChange => ({
    ...row,
    value: null,
  })
  const ok = Array(4).fill({ kind: "evaluated", status: "ok" })
  try {
    expect(f.run([f.ready])[3]).toMatchObject({ kind: "unsupported" })
    expect(run([])).toEqual(ok)
    expect(
      run([
        list(2),
        lifecycle(1, "Parachain"),
        deposit(1, 5n),
        deposit(2, 3n),
        f.account(1, [1, 0, 0, { reserved: 7n }]),
        current,
        old,
        future,
        votes(relayGenesis, relayGenesis),
        vote,
      ]),
    ).toMatchSnapshot(
      "missing registration rows, validation code and mismatched vote indexes",
    )
    expect(
      run([
        list(1),
        head,
        wasm(relayGenesis),
        wasm(assetHubGenesis),
        votes(assetHubGenesis),
        f.account(1, [1, 0, 0, { reserved: 8n }]),
      ]),
    ).toEqual(ok)
    const offboarding = lifecycle(3, "OffboardingParachain")
    expect(run([list(1, 1), offboarding])[1]).toMatchSnapshot(
      "duplicate listed IDs and a missing offboarding parachain without a registrar deposit",
    )
    expect(run([list(1), remove(offboarding)])).toEqual(ok)
    expect(run([remove(wasm(assetHubGenesis))])[2]).toMatchSnapshot(
      "one deleted code row affects past and future references",
    )
    expect(run([remove(old), remove(future), remove(deposit(2, 3n))])).toEqual(
      ok,
    )
  } finally {
    f.runner.dispose()
  }
})

test("relay messaging checks active DMP pages and HRMP indexes and queue totals", async () => {
  const f = await fixture(relayGenesis, relayMessaging)
  const { query } = await getTypedCodecs(relay)
  const { Dmp, Hrmp } = query
  const channel = { sender: 1, recipient: 2 }
  const second = { sender: 1, recipient: 3 }
  const meta = (first_full: bigint, first_free: bigint) =>
    f.row(
      f.key("Dmp", "DownwardMessageQueueMeta", 1),
      Dmp.DownwardMessageQueueMeta.value.enc({ first_full, first_free }),
    )
  const page = (index: bigint, id = 1) =>
    f.row(
      f.key("Dmp", "DownwardMessageQueuePages", id, index),
      Dmp.DownwardMessageQueuePages.value.enc({
        sent_at: 1,
        msg: new Uint8Array(),
      }),
    )
  const open = (msg_count: number, total_size: number, id = channel) =>
    f.row(
      f.key("Hrmp", "HrmpChannels", id),
      Hrmp.HrmpChannels.value.enc({
        msg_count,
        total_size,
        max_capacity: 8,
        max_total_size: 100,
        max_message_size: 50,
        mqc_head: undefined,
        sender_deposit: 0n,
        recipient_deposit: 0n,
      }),
    )
  const ingress = (recipient: number, ...senders: number[]) =>
    f.row(
      f.key("Hrmp", "HrmpIngressChannelsIndex", recipient),
      Hrmp.HrmpIngressChannelsIndex.value.enc(senders),
    )
  const egress = (...recipients: number[]) =>
    f.row(
      f.key("Hrmp", "HrmpEgressChannelsIndex", 1),
      Hrmp.HrmpEgressChannelsIndex.value.enc(recipients),
    )
  const messages = f.row(
    f.key("Hrmp", "HrmpChannelContents", channel),
    Hrmp.HrmpChannelContents.value.enc([
      { sent_at: 1, data: new Uint8Array([1]) },
      { sent_at: 2, data: new Uint8Array([2, 3]) },
    ]),
  )
  const request = (id: typeof channel) =>
    f.row(
      f.key("Hrmp", "HrmpOpenChannelRequests", id),
      Hrmp.HrmpOpenChannelRequests.value.enc({
        confirmed: false,
        _age: 0,
        sender_deposit: 0n,
        max_message_size: 50,
        max_capacity: 8,
        max_total_size: 100,
      }),
    )
  const requests = (...channels: (typeof channel)[]) =>
    f.row(
      f.key("Hrmp", "HrmpOpenChannelRequestsList"),
      Hrmp.HrmpOpenChannelRequestsList.value.enc(channels),
    )
  const count = (id: number, value: number) =>
    f.row(
      f.key("Hrmp", "HrmpOpenChannelRequestCount", id),
      Hrmp.HrmpOpenChannelRequestCount.value.enc(value),
    )
  const remove = (row: StorageChange): StorageChange => ({
    ...row,
    value: null,
  })
  const ok = Array(3).fill({ kind: "evaluated", status: "ok" })
  try {
    expect(f.run([f.ready, page(1n, 2)])).toEqual(ok)
    expect(
      f.run([
        meta(5n, 7n),
        page(4n),
        page(5n),
        page(7n),
        open(2, 4),
        egress(3),
        messages,
        requests(second),
        request(channel),
        count(2, 1),
      ]),
    ).toMatchSnapshot(
      "missing active page, invalid channel references and mismatched open requests",
    )
    expect(
      f.run([
        page(6n),
        remove(page(7n)),
        open(2, 3),
        ingress(2, 1),
        egress(2),
        requests(channel, second),
        request(second),
        count(1, 2),
        remove(count(2, 1)),
      ]),
    ).toEqual(ok)
    const orphanedContents = f.row(
      f.key("Hrmp", "HrmpChannelContents", second),
      messages.value,
    )
    const emptyContents = f.row(
      messages.key,
      Hrmp.HrmpChannelContents.value.enc([]),
    )
    expect(
      f.run([
        orphanedContents,
        emptyContents,
        open(0, 0),
        requests(channel, channel, second),
      ]),
    ).toMatchSnapshot(
      "contents without an open channel, a stored empty queue and duplicate requests",
    )
    expect(
      f.run([
        remove(orphanedContents),
        messages,
        open(2, 3),
        requests(channel, second),
      ]),
    ).toEqual(ok)
    expect(f.run([count(2, 0)])[2]).toMatchSnapshot(
      "stale zero counter for a sender without requests",
    )
    expect(f.run([remove(count(2, 0))])).toEqual(ok)
    expect(
      f.run([
        open(0, 0, second),
        ingress(2, 1, 1),
        ingress(3, 1),
        egress(3, 2),
      ]),
    ).toMatchSnapshot("duplicate ingress and unsorted egress indexes")
    expect(f.run([ingress(2, 1), egress(2, 3)])).toEqual(ok)
    expect(f.run([meta(6n, 5n)])[0]).toMatchSnapshot(
      "reversed downward message range",
    )
    expect(
      f.run([
        meta(6n, 7n),
        open(0, 0),
        remove(messages),
        requests(second),
        remove(request(channel)),
        count(1, 1),
      ]),
    ).toEqual(ok)
  } finally {
    f.runner.dispose()
  }
})

test("People checks reconcile Coinage assets, counted keys and uploaded chunk pages", async () => {
  const f = await fixture(peopleGenesis, individuality)
  const { query } = await getTypedCodecs(people)
  const { Coinage, People, ChunksManager } = query
  const ring = { type: "R2e9", value: undefined } as const
  const asset = (parents: number) => ({
    parents,
    interior: { type: "Here", value: undefined } as const,
  })
  const definition = (id: number, parents: number) =>
    f.row(
      f.key("Coinage", "Instances", id),
      Coinage.Instances.value.enc({
        asset_id: asset(parents),
        asset_unit: 1n,
        mode: { type: "Sufficient", value: undefined },
        current_load_deposit: undefined,
        old_load_deposit: undefined,
        creator: undefined,
      }),
    )
  const link = (id: number, parents: number) =>
    f.row(
      f.key("Coinage", "AssetToInstance", asset(parents), id),
      Coinage.AssetToInstance.value.enc(null),
    )
  const keyRow = f.row(
    f.key("People", "Keys", peopleGenesis),
    People.Keys.value.enc(2n),
  )
  const count = (number: number) =>
    f.row(
      f.key("People", "CounterForKeys"),
      People.CounterForKeys.value.enc(number),
    )
  const page = f.row(
    f.key("ChunksManager", "Chunks", ring, 0),
    ChunksManager.Chunks.value.enc([`0x${"11".repeat(96)}`]),
  )
  const commitment = (index: number) =>
    f.row(
      f.key("ChunksManager", "ChunkPageHashes", ring, index),
      ChunksManager.ChunkPageHashes.value.enc(relayGenesis),
    )
  const remove = (row: StorageChange): StorageChange => ({
    ...row,
    value: null,
  })
  const ok = Array(3).fill({ kind: "evaluated", status: "ok" })
  try {
    const beforeInitialization = {
      ...f.runtime,
      installed: { ...f.runtime.installed, specVersion: 2_005_000 },
    }
    expect(f.run([], beforeInitialization)[0]).toMatchObject({
      kind: "unsupported",
    })
    expect(f.run([f.ready, commitment(1)])).toEqual(ok)
    expect(f.run([definition(1, 0), link(1, 1), keyRow, page])).toMatchSnapshot(
      "mismatched Coinage asset, uncounted key and uncommitted page",
    )
    expect(
      f.run([remove(link(1, 1)), link(1, 0), count(1), commitment(0)]),
    ).toEqual(ok)
    expect(f.run([definition(2, 0), link(2, 0)])).toEqual(ok)
    expect(
      f.run([remove(definition(2, 0)), remove(keyRow), remove(commitment(0))]),
    ).toMatchSnapshot(
      "orphaned asset index, stale key counter and missing page commitment",
    )
    expect(f.run([remove(link(2, 0)), count(0), remove(page)])).toEqual(ok)
  } finally {
    f.runner.dispose()
  }
})

test("Asset Hub bounty checks reconcile payouts, parents, approvals and allocations", async () => {
  const f = await fixture(assetHubGenesis, bounties)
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
  const remove = (row: StorageChange): StorageChange => ({
    ...row,
    value: null,
  })
  const ok = Array(3).fill({ kind: "evaluated", status: "ok" })
  try {
    expect(f.run([f.ready])).toEqual(ok)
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
    ).toMatchSnapshot(
      "bounty fees, missing references and invalid child totals",
    )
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
    ).toEqual(ok)
    expect(f.run([remove(childCount(1)), childCount(1, 2)])).toMatchSnapshot(
      "equal overall counts with two wrong parent counters",
    )
    expect(f.run([childCount(1), childCount(0, 2)])).toEqual(ok)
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
    ).toEqual(ok)
  } finally {
    f.runner.dispose()
  }
})

test.each([
  [
    "Referenda",
    assetHubGenesis,
    "0x5b3096591215e8965fcd3a1b20ebe4d982443dcc6262021bd597cdd84d4bd136",
    referendaIntegrity,
  ],
  [
    "FellowshipReferenda",
    collectivesGenesis,
    "0x94c5f0bab639b97b5b06a59bab8402309634a1d9a033f78fe29ad2c3cdaa0332",
    fellowshipReferendaIntegrity,
  ],
  [
    "AmbassadorReferenda",
    collectivesGenesis,
    "0x94c5f0bab639b97b5b06a59bab8402309634a1d9a033f78fe29ad2c3cdaa0332",
    ambassadorReferendaIntegrity,
  ],
] as const)(
  "referenda on %s reconcile retained IDs, queued polls and tracks",
  async (pallet, genesis, codeHash, check) => {
    const f = await fixture(genesis, { check })
    const { query: hub } = await getTypedCodecs(assetHub)
    const { query: councils } = await getTypedCodecs(collectives)
    const runtime = {
      ...f.runtime,
      installed: { ...f.runtime.installed, codeHash },
    }
    const run = (rows: StorageChange[]) => f.run(rows, runtime)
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
    const ok = [{ kind: "evaluated", status: "ok" } as const]
    try {
      expect(f.run([f.ready])[0]).toMatchObject({ kind: "unsupported" })
      expect(run([count(1), ongoing(99, 2), metadata, queue])).toMatchSnapshot(
        "out of range ID, unknown track, invalid deadline and missing referenced poll",
      )
      expect(run([count(2), ongoing(knownTrack, 3), completed(0)])).toEqual(ok)
      expect(
        run([{ ...completed(0), value: null }, completed(2)])[0],
      ).toMatchSnapshot("unchanged count cannot hide a missing ID")
      expect(run([completed(0), { ...completed(2), value: null }])).toEqual(ok)
    } finally {
      f.runner.dispose()
    }
  },
)

test("Alliance proposal holds reconcile tickets by owner and hold reason", async () => {
  const f = await fixture(collectivesGenesis, {
    allianceProposalHolds: alliance.allianceProposalHolds,
  })
  const { query } = await getTypedCodecs(collectives)
  const ticket = (hash: Hex, amount: bigint) =>
    f.row(
      f.key("AllianceMotion", "CostOf", hash),
      query.AllianceMotion.CostOf.value.enc([f.address(1), amount]),
    )
  const hold = (who: number, amount: bigint) =>
    f.row(
      f.key("Balances", "Holds", f.address(who)),
      query.Balances.Holds.value.enc([
        {
          id: {
            type: "AllianceMotion",
            value: { type: "ProposalSubmission", value: undefined },
          },
          amount,
        },
        {
          id: { type: "Session", value: { type: "Keys", value: undefined } },
          amount: 9n,
        },
      ]),
    )
  const remove = (row: StorageChange): StorageChange => ({
    ...row,
    value: null,
  })
  const ok = [{ kind: "evaluated", status: "ok" } as const]
  try {
    expect(
      f.run([
        f.ready,
        ticket(relayGenesis, 5n),
        ticket(assetHubGenesis, 6n),
        hold(1, 11n),
      ]),
    ).toEqual(ok)
    expect(f.run([hold(1, 5n), hold(2, 6n)])).toMatchSnapshot(
      "amount held by the wrong owner",
    )
    expect(
      f.run([remove(hold(2, 6n)), remove(ticket(assetHubGenesis, 6n))]),
    ).toEqual(ok)
  } finally {
    f.runner.dispose()
  }
})

test.each([
  [
    "FellowshipCollective",
    "FellowshipReferenda",
    "AmbassadorReferenda",
    fellowshipVoteReferences,
  ],
  [
    "AmbassadorCollective",
    "AmbassadorReferenda",
    "FellowshipReferenda",
    ambassadorVoteReferences,
  ],
] as const)(
  "votes in %s resolve to the correct referendum instance",
  async (collective, referenda, other, check) => {
    const f = await fixture(collectivesGenesis, { check })
    const { query } = await getTypedCodecs(collectives)
    const poll = (pallet: typeof referenda) =>
      f.row(
        f.key(pallet, "ReferendumInfoFor", 2),
        query[pallet].ReferendumInfoFor.value.enc({ type: "Killed", value: 5 }),
      )
    const vote = f.row(
      f.key(collective, "Voting", 2, f.address(1)),
      query[collective].Voting.value.enc({ type: "Aye", value: 4 }),
    )
    const ok = [{ kind: "evaluated", status: "ok" } as const]
    try {
      expect(f.run([f.ready, poll(other), vote])).toMatchSnapshot(
        "referendum only exists in another instance",
      )
      expect(f.run([poll(referenda)])).toEqual(ok)
      expect(
        f.run([
          { ...poll(referenda), value: null },
          { ...vote, value: null },
        ]),
      ).toEqual(ok)
    } finally {
      f.runner.dispose()
    }
  },
)

test.each(runtimes)(
  "proxy and multisig verify runtime ordering and per-owner reserve coverage on $specName",
  async ({ genesis, descriptor }) => {
    const f = await fixture(genesis, proxyAndMultisig)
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
    const ok = Array(2).fill({ kind: "evaluated", status: "ok" })
    try {
      expect(f.run([f.ready])).toEqual(ok)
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
      ).toEqual(ok)
      expect(
        f.run([
          { ...announcement, value: null },
          reserve(1, 4n),
          { ...multisig(relayGenesis, []), value: null },
          reserve(2, 5n),
        ]),
      ).toEqual(ok)
    } finally {
      f.runner.dispose()
    }
  },
)

test.each(runtimes.filter(({ genesis }) => genesis !== relayGenesis))(
  "Aura slots and collator deposits agree with timestamp and balances on $specName",
  async ({ genesis }) => {
    const f = await fixture(genesis, blockProduction)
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
      f.row(
        f.key("Aura", "CurrentSlot"),
        query.Aura.CurrentSlot.value.enc(value),
      )
    const candidate = f.row(
      f.key("CollatorSelection", "CandidateList"),
      query.CollatorSelection.CandidateList.value.enc([
        { who: f.address(1), deposit: 7n },
      ]),
    )
    const reserve = (reserved: bigint) => f.account(1, [1, 0, 0, { reserved }])
    const ok = Array(2).fill({ kind: "evaluated", status: "ok" })
    try {
      expect(f.run([f.ready, slot(1n)])).toEqual(ok)
      expect(
        f.run([stamp(2n * duration + 1n), candidate, reserve(6n)]),
      ).toMatchSnapshot("mismatched slot and reservation")
      expect(f.run([slot(2n), reserve(7n)])).toEqual(ok)
      expect(f.run([f.account(1, null)])[1]).toMatchSnapshot(
        "candidate account removed",
      )
      expect(f.run([{ ...candidate, value: null }])).toEqual(ok)
    } finally {
      f.runner.dispose()
    }
  },
)

test.each([
  [relayGenesis, relaySessionKeys],
  [assetHubGenesis, parachainSessionKeys],
] as const)(
  "session key index matches exact key types and bytes on %s",
  async (genesis, check) => {
    const f = await fixture(genesis, { check })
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
    const remove = (row: StorageChange): StorageChange => ({
      ...row,
      value: null,
    })
    const ok = [{ kind: "evaluated", status: "ok" } as const]
    try {
      expect(f.run([f.ready, bundle])).toMatchSnapshot("bundle with no owners")
      expect(f.run(expected)).toEqual(ok)
      expect(f.run([wrong, stale])).toMatchSnapshot(
        "wrong validator and unregistered key type",
      )
      expect(f.run([...expected, remove(stale)])).toEqual(ok)
      expect(f.run([remove(bundle), ...expected.map(remove)])).toEqual(ok)
    } finally {
      f.runner.dispose()
    }
  },
)

test("Relay staking forwarding validates complete validators and dense offence pages", async () => {
  const f = await fixture(relayGenesis, stakingForwarding)
  const { query } = await getTypedCodecs(relay)
  const { ValidatorSet, OffenceSendQueueCursor, OffenceSendQueueOffences } =
    query.StakingAhClient
  const validators = (...owners: string[]) =>
    f.row(
      f.key("StakingAhClient", "ValidatorSet"),
      ValidatorSet.value.enc([1, owners]),
    )
  const cursor = (page: number) =>
    f.row(
      f.key("StakingAhClient", "OffenceSendQueueCursor"),
      OffenceSendQueueCursor.value.enc(page),
    )
  const page = (index: number) =>
    f.row(
      f.key("StakingAhClient", "OffenceSendQueueOffences", index),
      OffenceSendQueueOffences.value.enc([
        [1, { offender: f.address(1), reporters: [], slash_fraction: 0 }],
      ]),
    )
  const remove = (row: StorageChange): StorageChange => ({
    ...row,
    value: null,
  })
  const ok = Array(2).fill({ kind: "evaluated", status: "ok" })
  try {
    expect(f.run([f.ready])).toEqual(ok)
    expect(
      f.run([
        validators(f.address(2), f.address(1), f.address(1)),
        cursor(2),
        page(0),
        page(2),
      ]),
    ).toMatchSnapshot("unordered validator set and missing offence page")
    expect(f.run([validators(f.address(1), f.address(2)), page(1)])).toEqual(ok)
    expect(f.run([remove(page(2))])[1]).toMatchSnapshot(
      "cursor points beyond the last page",
    )
    expect(f.run([cursor(1)])).toEqual(ok)
    expect(
      f.run([
        cursor(0),
        remove(page(1)),
        remove(page(0)),
        remove(validators()),
      ]),
    ).toEqual(ok)
  } finally {
    f.runner.dispose()
  }
})

test("Asset Hub staking checks resolve bonds, native holds, registry counters and DAP keys", async () => {
  const f = await fixture(assetHubGenesis, staking)
  const { query } = await getTypedCodecs(assetHub)
  const { Staking, Balances, Dap } = query
  const runtime: RuntimeContext = {
    ...f.runtime,
    installed: {
      ...f.runtime.installed,
      codeHash:
        "0x5b3096591215e8965fcd3a1b20ebe4d982443dcc6262021bd597cdd84d4bd136",
    },
  }
  const run = (rows: StorageChange[]) => f.run(rows, runtime)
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
  const hold = (amount: bigint) =>
    f.row(
      f.key("Balances", "Holds", stash),
      Balances.Holds.value.enc([
        {
          id: { type: "Staking", value: { type: "Staking", value: undefined } },
          amount,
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
  const remove = (row: StorageChange): StorageChange => ({
    ...row,
    value: null,
  })
  const ok = Array(3).fill({ kind: "evaluated", status: "ok" })
  try {
    expect(run([f.ready])).toEqual(ok)
    expect(
      run([
        bond,
        ledger(controller, 12n),
        payee(controller),
        validator,
        nominator,
        allocation("unknown"),
      ]),
    ).toMatchSnapshot("mismatched ledger, payee, counters and budget recipient")
    expect(
      run([
        ledger(stash, 12n),
        payee(stash),
        remove(payee(controller)),
        hold(12n),
        counter("CounterForValidators", 1),
        counter("CounterForNominators", 1),
        allocation("validator_incentive"),
      ]),
    ).toEqual(ok)
    expect(run([hold(13n)])[1]).toMatchSnapshot("hold above the ledger total")
    expect(
      run([virtual, counter("CounterForVirtualStakers", 1), remove(hold(13n))]),
    ).toEqual(ok)
    expect(
      run([remove(virtual), counter("CounterForVirtualStakers", 0), hold(12n)]),
    ).toEqual(ok)
  } finally {
    f.runner.dispose()
  }
})

test("Delegated Staking reconciles each agent's assigned delegations", async () => {
  const f = await fixture(assetHubGenesis, { delegatedStakingIntegrity })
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
  const remove = (row: StorageChange): StorageChange => ({
    ...row,
    value: null,
  })
  const ok = [{ kind: "evaluated", status: "ok" } as const]
  try {
    expect(
      f.run([f.ready, agent(1, 6n), delegated(2, 1, 2n), delegated(3, 1, 4n)]),
    ).toEqual(ok)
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
    ).toEqual(ok)
    expect(f.run([delegated(3, 4, 3n), agent(4, 3n)])).toEqual(ok)
    expect(f.run([remove(delegated(3, 4, 3n)), remove(agent(4, 3n))])).toEqual(
      ok,
    )
  } finally {
    f.runner.dispose()
  }
})

test("nomination pools reconcile derived accounts, membership and active plus unlocking stake", async () => {
  const f = await fixture(assetHubGenesis, { nominationPoolsIntegrity })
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
  const remove = (row: StorageChange): StorageChange => ({
    ...row,
    value: null,
  })
  const ok = [{ kind: "evaluated", status: "ok" } as const]
  try {
    expect(f.run([f.ready])).toEqual(ok)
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
    ).toEqual(ok)
    expect(f.run([ledger(9n, 11n)])).toEqual(ok)
    expect(f.run([remove(ledger(9n, 11n)), total(0n)])).toEqual(ok)
    expect(
      f.run([
        remove(pool(1)),
        remove(lookup(bonded)),
        remove(member(1, id)),
        remove(bond),
      ]),
    ).toEqual(ok)
  } finally {
    f.runner.dispose()
  }
})

test("PSM reconciles approved pairs with the correct reserve route and decimal scaling", async () => {
  const f = await fixture(assetHubGenesis, { psmIntegrity })
  const { query } = await getTypedCodecs(assetHub)
  const { Psm, Assets, ForeignAssets } = query
  const runtime: RuntimeContext = {
    ...f.runtime,
    installed: {
      ...f.runtime.installed,
      codeHash:
        "0x5b3096591215e8965fcd3a1b20ebe4d982443dcc6262021bd597cdd84d4bd136",
    },
  }
  const run = (rows: StorageChange[]) => f.run(rows, runtime)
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
  const remove = (row: StorageChange): StorageChange => ({
    ...row,
    value: null,
  })
  const ok = [{ kind: "evaluated", status: "ok" } as const]
  try {
    expect(f.run([f.ready])[0]).toMatchObject({ kind: "unsupported" })
    expect(
      run([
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
      run([
        instance(2),
        localReserve(10n),
        foreignReserve(200n),
        remove(debt(unapproved, 1n)),
      ]),
    ).toEqual(ok)
    expect(
      run([
        instance(3),
        market(sameTrustBackedAsset, 2),
        debt(sameTrustBackedAsset, 800n),
      ]),
    ).toMatchObject([{ kind: "evaluated", status: "error" }])
    expect(run([localReserve(18n)])).toEqual(ok)
    expect(
      run([
        instance(2),
        remove(market(sameTrustBackedAsset, 2)),
        remove(debt(sameTrustBackedAsset, 800n)),
        localReserve(10n),
      ]),
    ).toEqual(ok)
    expect(run([remove(localReserve(10n)), debt(trustBacked, 99n)])).toEqual(ok)
    expect(run([debt(foreign, (1n << 128n) - 1n)])[0]).toMatchObject({
      kind: "execution-error",
    })
    expect(run([debt(foreign, 2n)])).toEqual(ok)
  } finally {
    f.runner.dispose()
  }
})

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

test("Revive checks bytecode, both reference types and both account mappings", async () => {
  const f = await fixture(assetHubGenesis, reviveChecks)
  const {
    query: { Revive },
  } = await getTypedCodecs(assetHub)
  const runtime: RuntimeContext = {
    ...f.runtime,
    installed: {
      ...f.runtime.installed,
      codeHash:
        "0x5b3096591215e8965fcd3a1b20ebe4d982443dcc6262021bd597cdd84d4bd136",
    },
  }
  const run = (rows: StorageChange[]) => f.run(rows, runtime)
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
  const remove = (row: StorageChange) => ({ ...row, value: null })
  const ok = Array(2).fill({ kind: "evaluated", status: "ok" })

  try {
    expect(
      run([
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
    ).toEqual(ok)
    expect(
      run([
        pristine(Buffer.from("abd")),
        badOriginal,
        info(abc, 1n),
        info(missing, 0n),
      ]),
    ).toMatchSnapshot("mismatched bytecode, mapping, metadata and refcount")
    expect(
      run([
        content,
        original(ethAddress, AccountId(0).dec(ethDerived)),
        remove(goodInfo),
        remove(info(missing, 0n)),
      ]),
    ).toMatchSnapshot("missing metadata and referenced hash")
    expect(run([goodInfo])).toEqual(ok)
    const scans = f.runner.sdk.counters.prefixScans
    const projections = f.runner.sdk.counters.projections
    expect(
      run([
        original(
          key(6),
          AccountId(0).dec(new Uint8Array(32).fill(0xee).fill(6, 0, 20)),
        ),
      ]),
    ).toEqual(ok)
    expect(f.runner.sdk.counters.projections - projections).toBe(1)
    expect(f.runner.sdk.counters.prefixScans).toBe(scans)
  } finally {
    f.runner.dispose()
  }
})

test("voter bags check threshold boundaries, reciprocal links and unique reachability", async () => {
  const f = await fixture(assetHubGenesis, { voterListIntegrity })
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
  const ok = [{ kind: "evaluated", status: "ok" } as const]

  try {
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
    ).toEqual(ok)
    const scans = f.runner.sdk.counters.prefixScans
    expect(
      f.run([
        node(2, first, first + 1n, undefined, 1),
        bag(second, 1, 2),
        node(5, maximum, maximum, 6, 6),
        node(6, maximum, maximum, 5, 5),
        count(5),
      ]),
    ).toMatchSnapshot(
      "wrong score, nonreciprocal cycle, shared head and three unreachable nodes",
    )
    expect(
      f.run([
        node(2, first, 0n, 1),
        bag(second, 3, 3),
        count(4),
        f.row(f.key("VoterList", "ListNodes", f.address(5)), null),
        f.row(f.key("VoterList", "ListNodes", f.address(6)), null),
      ]),
    ).toEqual(ok)
    expect(f.run([bag(first, 1, 3), bag(second)])).toMatchSnapshot(
      "wrong tail and stored empty bag",
    )
    expect(f.run([bag(first, 1, 2), bag(second, 3, 3)])).toEqual(ok)
    expect(f.runner.sdk.counters.prefixScans).toBe(scans)
  } finally {
    f.runner.dispose()
  }
})

test("election hashes and signed scores follow phase changes and the current round", async () => {
  const f = await fixture(assetHubGenesis, electionChecks)
  const runtime: RuntimeContext = {
    ...f.runtime,
    installed: {
      ...f.runtime.installed,
      codeHash:
        "0x5b3096591215e8965fcd3a1b20ebe4d982443dcc6262021bd597cdd84d4bd136",
    },
  }
  const run = (rows: StorageChange[]) => f.run(rows, runtime)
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
  const remove = (row: StorageChange) => ({ ...row, value: null })
  const ok = Array(2).fill({ kind: "evaluated", status: "ok" })

  try {
    expect(
      run([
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
    ).toEqual(ok)
    expect(
      run([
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
      run([
        voterDigest(7, 2, voterHash),
        voterPage(7, 1),
        targetDigest,
        submission(1),
        submission(2),
      ]),
    ).toEqual(ok)
    expect(run([scores([1, score], [1, score])])[0]).toMatchSnapshot(
      "duplicate submitter and unranked metadata",
    )
    const stronger = { ...score, sum_stake_squared: 2n }
    expect(
      run([submission(2, stronger), scores([2, stronger], [1, score])])[0],
    ).toMatchSnapshot("stronger score before weaker score")
    expect(run([scores([1, score], [2, stronger])])).toEqual(ok)
    expect(
      run([
        phase({ type: "SignedValidation", value: 51 }),
        remove(submission(2)),
      ]),
    ).toEqual(ok)
    expect(
      run([
        round(8),
        phase({ type: "Off", value: undefined }),
        remove(targets),
      ]),
    ).toEqual(ok)
    expect(
      run([
        phase({ type: "Snapshot", value: 1 }),
        voterPage(8, 1),
        voterDigest(8, 1, voterHash),
      ]),
    ).toEqual(ok)
    expect(
      run([
        f.row(
          f.key("MultiBlockElection", "PagedVoterSnapshotHash", 8, 1),
          new Uint8Array(33),
        ),
      ]).map(({ kind }) => kind),
    ).toEqual(["evaluated", "execution-error"])
    expect(run([voterDigest(8, 1, voterHash)])).toEqual(ok)
  } finally {
    f.runner.dispose()
  }
})

test("BEEFY authority roots follow activation and ordered current and queued sets", async () => {
  const f = await fixture(relayGenesis, {
    beefyMmrAuthorityRoots: relayMmr.beefyMmrAuthorityRoots,
  })
  const {
    query: { Beefy, BeefyMmrLeaf, System },
  } = await getTypedCodecs(relay)
  const runtime: RuntimeContext = {
    ...f.runtime,
    installed: {
      ...f.runtime.installed,
      codeHash:
        "0xc39acd52d281ad84224d45c78da39901dd37f2f80a9c2b85b03d0e902c6b762b",
    },
  }
  const run = (rows: StorageChange[]) => f.run(rows, runtime)
  const activation = f.row(
    f.key("Beefy", "GenesisBlock"),
    Uint8Array.of(1, 10, 0, 0, 0), // Some(10u32)
  )
  const height = (block: number) =>
    f.row(f.key("System", "Number"), System.Number.value.enc(block))
  const set = (id: bigint) =>
    f.row(f.key("Beefy", "ValidatorSetId"), Beefy.ValidatorSetId.value.enc(id))
  const first =
    "0x0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"
  const second =
    "0x02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5"
  const third =
    "0x02f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9"
  // OpenSSL Keccak-256 commitments built independently from the uncompressed keys.
  const root3 =
    "0xdadf1e633fc0af0bf0c4d4fb85e92dfc8aebae696c7b1e1befb8878bb3c9df25"
  const root1 =
    "0x3322f33946a3c503c916c8fc29768a547f01fa665e1eb22f9f66cf7e5a262012"
  const sentinel =
    "0x5380c7b7ae81a58eb98d9c78de4a1fd7fd9535fc953ed2be602daaa41767312a"
  const keys = (entry: "Authorities" | "NextAuthorities", ...list: Hex[]) =>
    f.row(f.key("Beefy", entry), Beefy[entry].value.enc(list))
  const commitment = (
    entry: "BeefyAuthorities" | "BeefyNextAuthorities",
    id: bigint,
    len: number,
    keyset_commitment: Hex,
  ) =>
    f.row(
      f.key("BeefyMmrLeaf", entry),
      BeefyMmrLeaf[entry].value.enc({ id, len, keyset_commitment }),
    )
  const ok = [{ kind: "evaluated", status: "ok" } as const]

  try {
    expect(run([f.ready, activation, height(9)])).toEqual(ok)
    expect(
      run([
        height(10),
        set(7n),
        keys("Authorities", first, second, third),
        keys("NextAuthorities", first),
        commitment("BeefyAuthorities", 7n, 3, root3),
        commitment("BeefyNextAuthorities", 8n, 1, root1),
      ]),
    ).toEqual(ok)
    expect(
      run([
        keys("Authorities", second, first, third),
        commitment("BeefyNextAuthorities", 9n, 1, root1),
      ]),
    ).toMatchSnapshot("reordered active keys and a mismatched queued set ID")
    expect(
      run([
        height(11),
        set(8n),
        keys("Authorities", first),
        keys("NextAuthorities", toHex(new Uint8Array(33))),
        commitment("BeefyAuthorities", 8n, 1, root1),
        commitment("BeefyNextAuthorities", 9n, 1, sentinel),
      ]),
    ).toEqual(ok)
    expect(run([height(12)])).toEqual(ok)
  } finally {
    f.runner.dispose()
  }
})
