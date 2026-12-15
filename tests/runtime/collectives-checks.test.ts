import { expect, test } from "bun:test"
import { Blake2256 } from "@polkadot-api/substrate-bindings"
import { getTypedCodecs } from "polkadot-api"
import { assetHub, collectives } from "../../.papi/descriptors/dist/index.js"
import * as alliance from "../../checks/collectives/alliance.ts"
import collectivesChecks from "../../checks/collectives/index.ts"
import * as membersAndSalary from "../../checks/collectives/members-and-salary.ts"
import {
  ambassadorRanks,
  ambassadorVoteReferences,
  fellowshipRanks,
  fellowshipVoteReferences,
  secretaryRanks,
} from "../../checks/collectives/ranks.ts"
import { referendaSchedulerAlarms } from "../../checks/collectives/referenda-alarms.ts"
import { nativeReserveObligationsCovered } from "../../checks/shared/native-reserves.ts"
import { collectivesV271CodeHash } from "../../checks/shared/reference-runtimes.ts"
import { totalIssuance } from "../../checks/shared/total-issuance.ts"
import exampleConfig from "../../config.example.ts"
import { StorageCodecs } from "../../src/chain/codecs.ts"
import {
  assetHubGenesis,
  collectivesGenesis,
  relayGenesis,
} from "../../src/chain/polkadot-genesis.ts"
import { toHex } from "../../src/chain/rpc.ts"
import type { Hex } from "../../src/chain/source.ts"
import type { RuntimeContext } from "../../src/invariants/definition.ts"
import { InvariantRunner } from "../../src/invariants/runner.ts"
import { StateStore } from "../../src/monitor/state-store.ts"
import { InvariantRegistry } from "../../src/runtime/registry.ts"
import { fixture, ok, referenceCodeHash, remove } from "./polkadot-fixture.ts"

test("referendum alarms address their own instance and ID across rescheduling", async () => {
  using f = await fixture(collectivesGenesis, { referendaSchedulerAlarms })
  const { query, tx } = await getTypedCodecs(collectives)
  const fellowship = "FellowshipReferenda"
  const ambassador = "AmbassadorReferenda"
  const root = {
    type: "system",
    value: { type: "Root", value: undefined },
  } as const
  const signed = {
    type: "system",
    value: { type: "Signed", value: f.address(1) },
  } as const
  const indexed = (
    pallet: typeof fellowship | typeof ambassador,
    height: number,
    slot: number,
  ) =>
    f.row(
      f.key(pallet, "ReferendumInfoFor", 7),
      query[pallet].ReferendumInfoFor.value.enc({
        type: "Ongoing",
        value: {
          track: 1,
          origin: root,
          proposal: { type: "Inline", value: new Uint8Array() },
          enactment: { type: "After", value: 1 },
          submitted: 1,
          submission_deposit: { who: f.address(1), amount: 0n },
          tally: { bare_ayes: 0, ayes: 0, nays: 0 },
          in_queue: false,
          alarm: [height, [height, slot]],
        },
      }),
    )
  const scheduled = (
    pallet: typeof fellowship | typeof ambassador,
    index: number,
    origin: typeof root | typeof signed = root,
  ) => ({
    priority: 128,
    origin,
    call: {
      type: "Inline" as const,
      value: Uint8Array.of(
        pallet === fellowship ? 61 : 71,
        5,
        ...tx[pallet].nudge_referendum.enc({ index }),
      ),
    },
  })
  const agenda = (
    height: number,
    ...tasks: (ReturnType<typeof scheduled> | undefined)[]
  ) =>
    f.row(
      f.key("Scheduler", "Agenda", height),
      query.Scheduler.Agenda.value.enc(tasks),
    )
  expect(
    f.run([
      f.ready,
      indexed(fellowship, 10, 0),
      indexed(ambassador, 10, 1),
      agenda(10, scheduled(fellowship, 7), scheduled(ambassador, 7)),
    ]),
  ).toEqual([ok])
  expect(
    f.run([
      agenda(10, scheduled(fellowship, 7, signed), scheduled(ambassador, 7)),
    ]),
  ).toMatchObject([
    {
      status: "error",
      details: { count: 1, referenda: [{ pallet: fellowship, index: 7 }] },
    },
  ])
  expect(
    f.run([agenda(10, scheduled(ambassador, 7), scheduled(ambassador, 8))]),
  ).toMatchObject([
    {
      status: "error",
      details: {
        count: 2,
        referenda: [
          { pallet: fellowship, index: 7 },
          { pallet: ambassador, index: 7 },
        ],
      },
    },
  ])
  expect(
    f.run([
      agenda(10, undefined, scheduled(ambassador, 7)),
      indexed(fellowship, 11, 0),
      agenda(11, scheduled(fellowship, 7)),
    ]),
  ).toEqual([ok])
  const completed = f.row(
    f.key(ambassador, "ReferendumInfoFor", 7),
    query.AmbassadorReferenda.ReferendumInfoFor.value.enc({
      type: "Killed",
      value: 10,
    }),
  )
  expect(f.run([completed, remove(agenda(10))])).toEqual([ok])
  expect(f.run([remove(agenda(11))])).toMatchObject([
    { status: "error", details: { count: 1 } },
  ])
})

test("Collectives Scheduler fingerprints the reviewed stale lookups and notices changed evidence", async () => {
  const schedulerIntegrity = collectivesChecks.schedulerIntegrity
  if (!schedulerIntegrity) throw new Error("Missing Scheduler invariant")
  using f = await fixture(collectivesGenesis, { schedulerIntegrity })
  const { query } = await getTypedCodecs(collectives)
  const lookup = (name: Hex, at: number) =>
    f.row(
      f.key("Scheduler", "Lookup", name),
      query.Scheduler.Lookup.value.enc([at, 0]),
    )
  const first = lookup(
    "0xe492436ec0a0e5c41512d77b22bffad5c121081ad7ac6e51f751b867fc8c3181",
    5_837_435,
  )
  const second = lookup(
    "0x2b3f31ce18f6c674672d779600b06bd41a848e42405a2241bf98c04203b92a6a",
    5_842_897,
  )
  const baseline = exampleConfig.knownIssues?.find(
    ({ checkId }) => checkId === "scheduler-integrity",
  )?.fingerprint
  if (!baseline) throw new Error("Missing reviewed Scheduler fingerprint")
  expect(f.run([f.ready, second, first])[0]).toMatchObject({
    fingerprint: baseline,
  })
  const changed = lookup(`0x${"01".repeat(32)}`, 5_842_897)
  expect(f.run([remove(second), changed])[0]).not.toMatchObject({
    fingerprint: baseline,
  })
  expect(f.run([remove(changed), second])[0]).toMatchObject({
    fingerprint: baseline,
  })
  const occupiedAgenda = f.row(
    f.key("Scheduler", "Agenda", 5_837_435),
    query.Scheduler.Agenda.value.enc([
      {
        priority: 0,
        call: { type: "Inline", value: new Uint8Array() },
        origin: { type: "system", value: { type: "Root", value: undefined } },
      },
    ]),
  )
  const occupied = f.run([occupiedAgenda])[0]
  expect(occupied).toMatchObject({ kind: "evaluated", status: "error" })
  expect(occupied).not.toHaveProperty("fingerprint")
  expect(f.run([remove(first), remove(second)])).toEqual([ok])
})

test("Alliance checks reconcile roles, retirement notices, active proposals and votes", async () => {
  using f = await fixture(collectivesGenesis, {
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
  const okResults = Array(3).fill(ok)
  expect(f.run([f.ready])).toEqual(okResults)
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
  ).toEqual(okResults)
  expect(f.run([remove(proposal)])[2]).toMatchObject({
    kind: "evaluated",
    status: "error",
  })
  expect(f.run([proposals([]), remove(votes([], []))])).toEqual(okResults)
})

test.each([
  ["FellowshipCollective", fellowshipRanks],
  ["AmbassadorCollective", ambassadorRanks],
  ["SecretaryCollective", secretaryRanks],
] as const)(
  "collective rank counts and both index directions agree for %s",
  async (pallet, ranked) => {
    using f = await fixture(collectivesGenesis, { ranked })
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
    expect(f.run([f.ready])).toEqual([ok])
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
    ).toEqual([ok])
    expect(f.run([count(0, 1), ...index(1, 1, second)])).toMatchSnapshot(
      "incorrect count and index above member rank",
    )
    const removed = index(1, 1, second).map((row) => ({
      ...row,
      value: null,
    }))
    expect(f.run([count(0, 2), ...removed])).toEqual([ok])
    const reduced = index(2, 0, first).map(remove)
    expect(f.run([member(first, 1), count(2, 0), ...reduced])).toEqual([ok])
    expect(f.run([count(2, null)])).toEqual([ok])
  },
)

test.each([
  ["FellowshipCore", membersAndSalary.fellowshipCoreMembers],
  ["AmbassadorCore", membersAndSalary.ambassadorCoreMembers],
] as const)(
  "core members reconcile evidence and block clocks in %s",
  async (pallet, check) => {
    using f = await fixture(collectivesGenesis, { check })
    const { query } = await getTypedCodecs(collectives)
    const id = f.address(1)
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
    expect(
      f.run([f.ready], f.withCodeHash(f.runtime.genesis))[0],
    ).toMatchObject({ kind: "unsupported" })
    expect(f.run([height(10), localHeight, evidence])).toMatchSnapshot(
      "evidence without a member",
    )
    expect(f.run([member(9, 11)])).toMatchSnapshot(
      "promotion after the current block",
    )
    const { projections } = f.runner.sdk.counters
    expect(f.run([validation])).toEqual([ok])
    expect(f.runner.sdk.counters.projections).toBe(projections)
    expect(f.run([member(12, 10)])[0]).toMatchObject({
      kind: "evaluated",
      status: "error",
    })
    expect(f.run([remove(member(0, 0)), remove(evidence)])).toEqual([ok])
  },
)

test.each([
  ["FellowshipSalary", membersAndSalary.fellowshipSalaryCycle],
  ["AmbassadorSalary", membersAndSalary.ambassadorSalaryCycle],
  ["SecretarySalary", membersAndSalary.secretarySalaryCycle],
] as const)(
  "salary checks claimant cycles and the payout budget in %s",
  async (pallet, check) => {
    using f = await fixture(collectivesGenesis, { check })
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
    expect(f.run([f.ready])).toEqual([ok])
    expect(f.run([claimant(1)])).toMatchSnapshot(
      "registered claimant without cycle",
    )
    expect(f.run([height(payout - 1), cycle(1, 10n)])).toEqual([ok])
    const { projections } = f.runner.sdk.counters
    expect(f.run([height(payout)])).toMatchSnapshot("payout above budget")
    expect(f.runner.sdk.counters.projections).toBe(projections)
    expect(f.run([cycle(1, 9n)])).toEqual([ok])
    expect(f.run([claimant(2)])[0]).toMatchObject({
      kind: "evaluated",
      status: "error",
    })
    expect(f.run([remove(claimant(2))])).toEqual([ok])
  },
)

test("Alliance proposal holds reconcile tickets by owner and hold reason", async () => {
  using f = await fixture(collectivesGenesis, {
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
  expect(
    f.run([
      f.ready,
      ticket(relayGenesis, 5n),
      ticket(assetHubGenesis, 6n),
      hold(1, 11n),
    ]),
  ).toEqual([ok])
  expect(f.run([hold(1, 5n), hold(2, 6n)])).toMatchSnapshot(
    "amount held by the wrong owner",
  )
  expect(
    f.run([remove(hold(2, 6n)), remove(ticket(assetHubGenesis, 6n))]),
  ).toEqual([ok])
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
    using f = await fixture(collectivesGenesis, { check })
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
    expect(f.run([f.ready, poll(other), vote])).toMatchSnapshot(
      "referendum only exists in another instance",
    )
    expect(f.run([poll(referenda)])).toEqual([ok])
    expect(f.run([remove(poll(referenda)), remove(vote)])).toEqual([ok])
  },
)

test("issuance evaluates on Collectives using the upgrade marker without a migration cursor", async () => {
  // Issuance dependencies and their SCALE types from finalized Collectives block 10,307,885.
  const metadata = await Bun.file(
    new URL("../fixtures/runtime/collectives-issuance.scale", import.meta.url),
  ).bytes()
  const installed = {
    blockHash: collectivesGenesis,
    metadata,
    metadataHash: toHex(Blake2256(metadata)),
    codeHash: referenceCodeHash(collectivesGenesis),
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

test("Collectives candidate and proxy deposits share the payer's native reserves until release", async () => {
  using f = await fixture(collectivesGenesis, {
    nativeReserveObligationsCovered,
  })
  const runtime = f.withCodeHash(collectivesV271CodeHash)
  const { query } = await getTypedCodecs(collectives)
  const who = f.address(1)
  const reserved = (amount: bigint) =>
    f.account(1, [1, 0, 0, { reserved: amount }])
  const candidates = (deposit: bigint) =>
    f.row(
      f.key("CollatorSelection", "CandidateList"),
      query.CollatorSelection.CandidateList.value.enc([{ who, deposit }]),
    )
  const proxy = f.row(
    f.key("Proxy", "Proxies", who),
    query.Proxy.Proxies.value.enc([
      [
        {
          delegate: f.address(2),
          proxy_type: { type: "Any", value: undefined },
          delay: 0,
        },
      ],
      25n,
    ]),
  )
  expect(
    f.run([f.ready, reserved(100n), proxy, candidates(75n)], runtime),
  ).toEqual([ok])
  const scans = f.runner.sdk.counters.prefixScans
  expect(f.run([candidates(76n)], runtime)).toMatchObject([
    {
      status: "error",
      details: {
        count: 1,
        jointOnly: 1,
        accounts: [
          { account: who, required: "101", collator: "76", proxy: "25" },
        ],
      },
    },
  ])
  expect(f.run([reserved(25n), remove(candidates(76n))], runtime)).toEqual([ok])
  expect(f.run([remove(proxy), candidates(26n)], runtime)).toMatchObject([
    { status: "error", details: { jointOnly: 0 } },
  ])
  expect(f.run([reserved(26n)], runtime)).toEqual([ok])
  expect(f.runner.sdk.counters.prefixScans).toBe(scans)
})
