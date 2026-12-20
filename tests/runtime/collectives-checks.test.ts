import { expect, test } from "bun:test"
import { Blake2256 } from "@polkadot-api/substrate-bindings"
import { getTypedCodecs } from "polkadot-api"
import { assetHub, collectives } from "../../.papi/descriptors/dist/index.js"
import collectivesChecks from "../../checks/collectives/index.ts"
import {
  ambassadorCoreMembers,
  ambassadorSalaryCycle,
  fellowshipCoreMembers,
  fellowshipSalaryCycle,
  secretarySalaryCycle,
} from "../../checks/collectives/members-and-salary.ts"
import {
  ambassadorRanks,
  ambassadorVoteReferences,
  fellowshipRanks,
  fellowshipVoteReferences,
  secretaryRanks,
} from "../../checks/collectives/ranks.ts"
import { referendaSchedulerAlarms } from "../../checks/collectives/referenda-alarms.ts"
import { nativeReserveObligationsCovered } from "../../checks/shared/native-reserves.ts"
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
import { fixture, proxyGrant, remove } from "./polkadot-fixture.ts"

const { query, tx } = await getTypedCodecs(collectives)

test("referendum alarms address their own instance and ID across rescheduling", async () => {
  using f = await fixture(collectivesGenesis, { referendaSchedulerAlarms })
  const write = f.rows(query)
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
  ) => write("Scheduler", "Agenda", [height], tasks)
  f.expectOk([
    f.ready,
    indexed(fellowship, 10, 0),
    indexed(ambassador, 10, 1),
    agenda(10, scheduled(fellowship, 7), scheduled(ambassador, 7)),
  ])
  expect(
    f.run([
      agenda(10, scheduled(fellowship, 7, signed), scheduled(ambassador, 7)),
    ]),
  ).toMatchSnapshot("signed nudge")
  expect(
    f.run([agenda(10, scheduled(ambassador, 7), scheduled(ambassador, 8))]),
  ).toMatchSnapshot("wrong instance and index")
  f.expectOk([
    agenda(10, undefined, scheduled(ambassador, 7)),
    indexed(fellowship, 11, 0),
    agenda(11, scheduled(fellowship, 7)),
  ])
  const completed = f.row(
    f.key(ambassador, "ReferendumInfoFor", 7),
    query.AmbassadorReferenda.ReferendumInfoFor.value.enc({
      type: "Killed",
      value: 10,
    }),
  )
  f.expectOk([completed, remove(agenda(10))])
  expect(f.run([remove(agenda(11))])).toMatchObject([
    { status: "error", details: { count: 1 } },
  ])
})

test("Collectives Scheduler fingerprints the reviewed stale lookups and notices changed evidence", async () => {
  const schedulerIntegrity = collectivesChecks.schedulerIntegrity
  if (!schedulerIntegrity) throw new Error("Missing Scheduler invariant")
  using f = await fixture(collectivesGenesis, { schedulerIntegrity })
  const write = f.rows(query)
  const lookup = (name: Hex, at: number) =>
    write("Scheduler", "Lookup", [name], [at, 0])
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
  const occupiedAgenda = write(
    "Scheduler",
    "Agenda",
    [5_837_435],
    [
      {
        priority: 0,
        call: { type: "Inline", value: new Uint8Array() },
        origin: { type: "system", value: { type: "Root", value: undefined } },
      },
    ],
  )
  const occupied = f.run([occupiedAgenda])[0]
  expect(occupied).toMatchObject({ kind: "evaluated", status: "error" })
  expect(occupied).not.toHaveProperty("fingerprint")
  f.expectOk([remove(first), remove(second)])
})

test("rank counts and both index directions stay local to each collective", async () => {
  using f = await fixture(collectivesGenesis, {
    fellowshipRanks,
    ambassadorRanks,
    secretaryRanks,
  })
  const write = f.rows(query)
  const pallet = "FellowshipCollective"
  const first = f.address(1)
  const second = f.address(2)
  const member = (account: string, rank: number) =>
    write(pallet, "Members", [account], rank)
  const count = (rank: number, value: number) =>
    write(pallet, "MemberCount", [rank], value)
  const index = (rank: number, slot: number, account: string) => [
    write(pallet, "IdToIndex", [rank, account], slot),
    write(pallet, "IndexToId", [rank, slot], account),
  ]
  const unindexed = write("AmbassadorCollective", "Members", [first], 0)
  const stale = write("SecretaryCollective", "MemberCount", [0], 1)
  expect(
    f.run([
      f.ready,
      member(first, 2),
      member(second, 0),
      count(0, 2),
      ...index(0, 1, first),
      unindexed,
    ]),
  ).toMatchSnapshot("unindexed members and absent cumulative rank counts")
  f.expectOk([
    remove(unindexed),
    count(1, 1),
    count(2, 1),
    ...index(0, 0, second),
    ...index(1, 0, first),
    ...index(2, 0, first),
  ])
  const excess = index(1, 1, second)
  expect(f.run([count(0, 1), ...excess, stale])).toMatchSnapshot(
    "incorrect counts and index above member rank",
  )
  f.expectOk([count(0, 2), ...excess.map(remove), remove(stale)])
  f.expectOk([member(first, 1), count(2, 0), ...index(2, 0, first).map(remove)])
  f.expectOk([remove(count(2, 0))])
})

test("core evidence requires a member in the same instance and uses the relay clock", async () => {
  using f = await fixture(collectivesGenesis, {
    fellowshipCoreMembers,
    ambassadorCoreMembers,
  })
  const write = f.rows(query)
  const id = f.address(1)
  const member = (last_proof: number, last_promotion: number) =>
    write("FellowshipCore", "Member", [id], {
      last_proof,
      last_promotion,
      is_active: true,
    })
  const evidence = write(
    "AmbassadorCore",
    "MemberEvidence",
    [id],
    [{ type: "Retention", value: undefined }, new Uint8Array()],
  )
  expect(
    f.run([
      f.ready,
      write("System", "Number", [], 500),
      write("ParachainSystem", "LastRelayChainBlockNumber", [], 10),
      evidence,
      member(9, 10),
    ]),
  ).toMatchSnapshot("evidence in the wrong instance")
  const ambassador = write("AmbassadorCore", "Member", [id], {
    last_proof: 10,
    last_promotion: 9,
    is_active: true,
  })
  f.expectOk([ambassador])
  expect(f.run([member(9, 11)])).toMatchSnapshot(
    "promotion after the current block",
  )
  const { projections } = f.runner.sdk.counters
  f.expectOk([
    write("ParachainSystem", "ValidationData", [], {
      parent_head: new Uint8Array(),
      relay_parent_number: 11,
      relay_parent_storage_root: relayGenesis,
      max_pov_size: 0,
    }),
  ])
  expect(f.runner.sdk.counters.projections).toBe(projections)
  expect(f.run([member(12, 10)])[0]).toMatchObject({
    kind: "evaluated",
    status: "error",
  })
  f.expectOk([remove(member(12, 10)), remove(ambassador), remove(evidence)])
})

test("salary claimants and payout budgets are scoped to their own cycles", async () => {
  using f = await fixture(collectivesGenesis, {
    fellowshipSalaryCycle,
    ambassadorSalaryCycle,
    secretarySalaryCycle,
  })
  const write = f.rows(query)
  const pallet = "FellowshipSalary"
  const start = 100
  const payout =
    start +
    new StorageCodecs().u32Constant(
      f.runtime.installed,
      pallet,
      "RegistrationPeriod",
    )
  const height = (number: number) => write("System", "Number", [], number)
  const claimant = (
    instance: typeof pallet | "AmbassadorSalary" | "SecretarySalary",
    last_active: number,
  ) =>
    write(instance, "Claimant", [f.address(1)], {
      last_active,
      status: { type: "Nothing", value: undefined },
    })
  const cycle = (
    total_registrations: bigint,
    total_unregistered_paid: bigint,
  ) =>
    write(pallet, "Status", [], {
      cycle_index: 1,
      cycle_start: start,
      budget: 9n,
      total_registrations,
      total_unregistered_paid,
    })
  const ambassador = claimant("AmbassadorSalary", 1)
  const secretary = claimant("SecretarySalary", 1)
  expect(
    f.run([
      f.ready,
      height(payout - 1),
      cycle(5n, 5n),
      claimant(pallet, 1),
      ambassador,
    ]),
  ).toMatchSnapshot("another instance's cycle cannot cover a claimant")
  f.expectOk([remove(ambassador)])
  const { projections } = f.runner.sdk.counters
  const overBudget = f.run([height(payout)])
  expect(overBudget).toMatchSnapshot(
    "unregistered payouts above the remaining budget",
  )
  expect(f.runner.sdk.counters.projections).toBe(projections)
  f.expectOk([cycle(5n, 4n)])
  expect(f.run([cycle(10n, 1n)])).toEqual(overBudget)
  f.expectOk([cycle(10n, 0n)])
  expect(f.run([claimant(pallet, 2), secretary])).toMatchSnapshot(
    "future and missing cycles",
  )
  f.expectOk([remove(claimant(pallet, 2)), remove(secretary)])
})

test("votes require the matching referendum even when the other collective uses the same ID", async () => {
  using f = await fixture(collectivesGenesis, {
    fellowshipVoteReferences,
    ambassadorVoteReferences,
  })
  const write = f.rows(query)
  const poll = (pallet: "FellowshipReferenda" | "AmbassadorReferenda") =>
    write(pallet, "ReferendumInfoFor", [2], { type: "Killed", value: 5 })
  const vote = (pallet: "FellowshipCollective" | "AmbassadorCollective") =>
    write(pallet, "Voting", [2, f.address(1)], { type: "Aye", value: 4 })
  const fellowship = poll("FellowshipReferenda")
  const ambassador = poll("AmbassadorReferenda")
  expect(
    f.run([
      f.ready,
      vote("FellowshipCollective"),
      vote("AmbassadorCollective"),
      fellowship,
    ]),
  ).toMatchSnapshot("missing Ambassador poll")
  expect(f.run([remove(fellowship), ambassador])).toMatchSnapshot(
    "missing Fellowship poll",
  )
  f.expectOk([fellowship])
  f.expectOk([remove(ambassador), remove(vote("AmbassadorCollective"))])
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
    codeHash: collectivesGenesis,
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
  const write = f.rows(query)
  const who = f.address(1)
  const candidates = (deposit: bigint) =>
    write("CollatorSelection", "CandidateList", [], [{ who, deposit }])
  const proxy = write(
    "Proxy",
    "Proxies",
    [who],
    [[proxyGrant(f.address(2), "Any")], 25n],
  )
  f.expectOk([f.ready, f.reserved(1, 100n), proxy, candidates(75n)])
  const scans = f.runner.sdk.counters.prefixScans
  expect(f.run([candidates(76n)])).toMatchSnapshot(
    "combined deposits exceed reserves",
  )
  f.expectOk([f.reserved(1, 25n), remove(candidates(76n))])
  expect(f.run([remove(proxy), candidates(26n)])).toMatchObject([
    { status: "error", details: { jointOnly: 0 } },
  ])
  f.expectOk([f.reserved(1, 26n)])
  expect(f.runner.sdk.counters.prefixScans).toBe(scans)
})
