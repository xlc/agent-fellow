import { expect, test } from "bun:test"
import {
  Blake2256,
  decAnyMetadata,
  metadata,
} from "@polkadot-api/substrate-bindings"
import { getTypedCodecs } from "polkadot-api"
import { relay } from "../../.papi/descriptors/dist/index.js"
import * as relayConsensus from "../../checks/relay/consensus.ts"
import * as relayHistory from "../../checks/relay/history.ts"
import * as relayMessaging from "../../checks/relay/messaging.ts"
import * as relayMmr from "../../checks/relay/mmr.ts"
import {
  paraPendingAvailability,
  paraSessionValidatorGroups,
} from "../../checks/relay/para-session-groups.ts"
import * as relayParas from "../../checks/relay/paras.ts"
import * as stakingForwarding from "../../checks/relay/staking-forwarding.ts"
import { nativeReserveObligationsCovered } from "../../checks/shared/native-reserves.ts"
import exampleConfig from "../../config.example.ts"
import { StorageCodecs } from "../../src/chain/codecs.ts"
import {
  assetHubGenesis,
  relayGenesis,
} from "../../src/chain/polkadot-genesis.ts"
import { toHex } from "../../src/chain/rpc.ts"
import type { Hex } from "../../src/chain/source.ts"
import { fixture, remove } from "./polkadot-fixture.ts"

const { query } = await getTypedCodecs(relay)

function sessionRows(f: Awaited<ReturnType<typeof fixture>>) {
  const write = f.rows(query)
  const current = (index: number) =>
    write("ParasShared", "CurrentSessionIndex", [], index)
  const live = (groups: number[][]) =>
    write("ParaScheduler", "ValidatorGroups", [], groups)
  const stored = (index: number, groups: number[][]) =>
    write("ParaSessionInfo", "Sessions", [index], {
      active_validator_indices: [0, 1, 2, 3],
      random_seed: relayGenesis,
      dispute_period: 6,
      validators: [],
      discovery_keys: [],
      assignment_keys: [],
      validator_groups: groups,
      n_cores: groups.length,
      zeroth_delay_tranche_width: 0,
      relay_vrf_modulo_samples: 0,
      n_delay_tranches: 0,
      no_show_slots: 0,
      needed_approvals: 0,
    })
  return { current, live, stored }
}

test("Relay Scheduler groups match the current parachain session through rotation", async () => {
  using f = await fixture(relayGenesis, { paraSessionValidatorGroups })
  const { current, live, stored } = sessionRows(f)
  const first = [
    [0, 1],
    [2, 3],
  ]
  const second = [
    [2, 3],
    [0, 1],
  ]
  f.expectOk([f.ready])
  f.expectOk([current(8), live(first), stored(8, first)])
  const scans = f.runner.sdk.counters.prefixScans
  expect(f.run([live(second)])).toMatchObject([
    {
      status: "error",
      details: { session: 8, liveGroups: 2, retainedGroups: 2 },
    },
  ])
  f.expectOk([current(9), stored(9, second)])
  f.expectOk([remove(stored(8, first))])
  expect(f.run([remove(stored(9, second))])).toMatchObject([
    {
      status: "error",
      details: { session: 9, retainedGroups: null },
    },
  ])
  expect(f.runner.sdk.counters.prefixScans).toBe(scans)
})

test("relay reserve backing retains a registrar deposit until its pending refund is paid", async () => {
  using f = await fixture(relayGenesis, { nativeReserveObligationsCovered })
  const layout = decAnyMetadata(f.runtime.installed.metadata)
  if (layout.metadata.tag !== "v14")
    throw new Error("Expected Relay reference metadata v14")
  const registrar = layout.metadata.value.pallets.find(
    ({ name }) => name === "Registrar",
  )?.storage
  const paras = registrar?.items.find(({ name }) => name === "Paras")
  if (!registrar || !paras) throw new Error("Missing Registrar fixture")
  registrar.items.push({ ...paras, name: "PendingRefunds" })
  const bytes = metadata.enc(layout)
  const runtime = {
    ...f.runtime,
    installed: {
      ...f.runtime.installed,
      metadata: bytes,
      metadataHash: toHex(Blake2256(bytes)),
      codeHash: assetHubGenesis,
    },
  } as const
  const write = f.rows(query)
  const account = f.address(1)
  const para = 2001
  const deposit = query.Registrar.Paras.value.enc({
    manager: account,
    deposit: 30n,
    locked: undefined,
  })
  const active = f.row(f.key("Registrar", "Paras", para), deposit)
  const pending = f.row(
    new StorageCodecs()
      .get(runtime.installed, "Registrar", "PendingRefunds")
      .key(para),
    deposit,
  )
  const reserved = (amount: bigint) =>
    f.account(1, [1, 0, 0, { reserved: amount }])
  const proxy = write(
    "Proxy",
    "Proxies",
    [account],
    [
      [
        {
          delegate: f.address(2),
          proxy_type: { type: "Any", value: undefined },
          delay: 0,
        },
      ],
      40n,
    ],
  )

  f.expectOk([f.ready, reserved(70n), proxy, active], runtime)
  f.expectOk([remove(active), pending], runtime)
  expect(f.run([reserved(60n)], runtime)).toMatchObject([
    {
      status: "error",
      details: {
        count: 1,
        jointOnly: 1,
        accounts: [
          {
            account,
            required: "70",
            reserved: "60",
            registration: "0",
            pendingRefund: "30",
          },
        ],
      },
    },
  ])
  f.expectOk([remove(pending), reserved(40n)], runtime)
})

test("relay authority and BABE checks report invalid state and clear on replacement data", async () => {
  using f = await fixture(relayGenesis, relayConsensus)
  const write = f.rows(query)
  const byteKey = `0x${"01".repeat(32)}` as const
  const beefyKey = `0x02${"01".repeat(32)}` as const
  const { Babe } = query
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
    write(
      "Session",
      "QueuedKeys",
      [],
      [
        [f.address(1), keys],
        [f.address(valid ? 2 : 1), keys],
      ],
    ),
    write(
      "AuthorityDiscovery",
      "Keys",
      [],
      valid ? [byteKey] : [byteKey, byteKey],
    ),
    write("Babe", "GenesisSlot", [], 10n),
    write("Babe", "CurrentSlot", [], valid ? 10n : 9n),
    f.row(
      f.key("Babe", "EpochConfig"),
      valid
        ? Babe.EpochConfig.value.enc({
            c: [1n, 4n],
            allowed_slots: { type: "PrimarySlots", value: undefined },
          })
        : null,
    ),
    write(
      "Babe",
      "SkippedEpochs",
      [],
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
    write(
      "Grandpa",
      "Authorities",
      [],
      valid
        ? [[byteKey, 1n]]
        : [
            [byteKey, 1n],
            [byteKey, 1n],
          ],
    ),
    write(
      "Beefy",
      "NextAuthorities",
      [],
      valid ? [beefyKey] : [beefyKey, beefyKey],
    ),
    write("System", "Number", [], 10),
    write("AccumulateForward", "LastForwardBlock", [], valid ? 10 : 11),
  ]
  f.expectOk([f.ready])
  const invalid = f.run(steps(false))
  expect(
    invalid.filter(
      (outcome) => outcome.kind === "evaluated" && outcome.status === "error",
    ),
  ).toHaveLength(8)
  f.expectOk(steps(true))
})

test("relay MMR peaks match a straightforward postorder append simulation", async () => {
  using f = await fixture(relayGenesis, {
    mmrPeakPositions: relayMmr.mmrPeakPositions,
  })
  const write = f.rows(query)
  const { Mmr } = query
  const leafCount = (leaves: number) =>
    write("Mmr", "NumberOfLeaves", [], BigInt(leaves))
  const node = (position: bigint, present: boolean) =>
    f.row(
      f.key("Mmr", "Nodes", position),
      present ? Mmr.Nodes.value.enc(relayGenesis) : null,
    )
  let next = 0n
  let former: bigint[] = []
  const stack: { position: bigint; height: number }[] = []
  f.expectOk([f.ready])
  for (let leaves = 1; leaves <= 24; leaves++) {
    let root = { position: next++, height: 0 }
    while (stack.at(-1)?.height === root.height) {
      stack.pop()
      root = { position: next++, height: root.height + 1 }
    }
    stack.push(root)
    const positions = stack.map(({ position }) => position)
    const removed = former.filter((position) => !positions.includes(position))
    f.expectOk([
      leafCount(leaves),
      ...removed.map((position) => node(position, false)),
      ...positions.map((position) => node(position, true)),
    ])
    former = positions
  }
  expect(f.run([node(1n, true)])).toMatchSnapshot("unexpected non-peak node")
  f.expectOk([node(1n, false)])
})

test("relay BEEFY checks start at the configured genesis block", async () => {
  const { beefySetSessions, beefyMmrAuthoritySets } = relayMmr
  using f = await fixture(relayGenesis, {
    beefySetSessions,
    beefyMmrAuthoritySets,
  })
  const write = f.rows(query)
  const genesis = f.row(
    f.key("Beefy", "GenesisBlock"),
    Uint8Array.of(1, 10, 0, 0, 0), // Some(10u32)
  )
  const height = (value: number) => write("System", "Number", [], value)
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
  const current = write("Beefy", "ValidatorSetId", [], 7n)
  f.expectOk([f.ready, genesis, height(9)])
  expect(
    f.run([height(10), current, session(8n, 1), ...commitments(9n, 0)]),
  ).toMatchSnapshot(
    "missing active session, future session, and invalid commitments",
  )
  f.expectOk([session(7n, 1), session(8n, null), ...commitments(8n, 1)])
})

test("relay history checks follow report and session index changes", async () => {
  using f = await fixture(relayGenesis, relayHistory)
  const write = f.rows(query)

  const index = write(
    "Offences",
    "ConcurrentReportsIndex",
    [`0x${"11".repeat(16)}`, new Uint8Array()],
    [relayGenesis],
  )
  const report = write("Offences", "Reports", [relayGenesis], {
    offender: [f.address(1), { total: 0n, own: 0n, others: [] }],
    reporters: [],
  })
  const historical = (id: number) =>
    write("Historical", "HistoricalSessions", [id], [relayGenesis, 1])
  const range = write("Historical", "StoredRange", [], [5, 7])
  const setId = (id: bigint) => write("Grandpa", "CurrentSetId", [], id)
  const setSession = (id: bigint) => write("Grandpa", "SetIdSession", [id], 3)
  f.expectOk([f.ready])
  expect(
    f.run([index, historical(5), setId(2n), setSession(3n)]),
  ).toMatchSnapshot(
    "missing report and range with inconsistent GRANDPA sessions",
  )
  f.expectOk([report, range, historical(6), setId(3n)])
  expect(f.run([historical(7)])[1]).toMatchSnapshot("exclusive upper endpoint")
  f.expectOk([remove(historical(7))])
  expect(
    f.run([remove(report), remove(range), remove(setSession(3n))]),
  ).toMatchSnapshot("referenced rows removed")
  f.expectOk([
    remove(index),
    remove(historical(5)),
    remove(historical(6)),
    setSession(3n),
  ])
})

test("relay parachain validator indices use the full validator set of the matching session", async () => {
  using f = await fixture(relayGenesis, {
    parachainValidatorIndices: relayHistory.parachainValidatorIndices,
  })
  const write = f.rows(query)
  const paraSession = write("ParasShared", "CurrentSessionIndex", [], 3)
  const session = write("Session", "CurrentIndex", [], 3)
  const validators = write(
    "Session",
    "Validators",
    [],
    [f.address(1), f.address(2), f.address(3)],
  )
  const indices = (active: number[]) =>
    write("ParasShared", "ActiveValidatorIndices", [], active)
  f.expectOk([f.ready, validators, indices([2, 3, 2]), paraSession])
  expect(f.run([session])).toMatchSnapshot("duplicate and out of bounds")
  f.expectOk([indices([2])])
})

test("relay parachain registration reconciles live rows, code references and manager reserves", async () => {
  using f = await fixture(relayGenesis, relayParas)
  const write = f.rows(query)

  const manager = f.address(1)
  const deposit = (id: number, amount: bigint) =>
    write("Registrar", "Paras", [id], {
      manager,
      deposit: amount,
      locked: undefined,
    })
  const list = (...ids: number[]) => write("Paras", "Parachains", [], ids)
  const lifecycle = (id: number, type: "Parachain" | "OffboardingParachain") =>
    write("Paras", "ParaLifecycles", [id], { type, value: undefined })
  const head = write("Paras", "Heads", [1], new Uint8Array([1]))
  const current = write("Paras", "CurrentCodeHash", [1], relayGenesis)
  const old = write("Paras", "PastCodeHash", [[2, 5]], assetHubGenesis)
  const future = write("Paras", "FutureCodeHash", [1], assetHubGenesis)
  const wasm = (hash: Hex) =>
    write("Paras", "CodeByHash", [hash], new Uint8Array([0]))
  const votes = (...hashes: Hex[]) =>
    write("Paras", "PvfActiveVoteList", [], hashes)
  const vote = write("Paras", "PvfActiveVoteMap", [assetHubGenesis], {
    votes_accept: [],
    votes_reject: [],
    age: 0,
    created_at: 0,
    causes: [],
  })
  f.expectOk([f.ready])
  expect(
    f.run([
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
  f.expectOk([
    list(1),
    head,
    wasm(relayGenesis),
    wasm(assetHubGenesis),
    votes(assetHubGenesis),
    f.account(1, [1, 0, 0, { reserved: 8n }]),
  ])
  const offboarding = lifecycle(3, "OffboardingParachain")
  expect(f.run([list(1, 1), offboarding])[1]).toMatchSnapshot(
    "duplicate listed IDs and a missing offboarding parachain without a registrar deposit",
  )
  f.expectOk([list(1), remove(offboarding)])
  expect(f.run([remove(wasm(assetHubGenesis))])[2]).toMatchSnapshot(
    "one deleted code row affects past and future references",
  )
  f.expectOk([remove(old), remove(future), remove(deposit(2, 3n))])
})

test("relay messaging checks active DMP pages and HRMP indexes and queue totals", async () => {
  using f = await fixture(relayGenesis, relayMessaging)
  const write = f.rows(query)
  const { Hrmp } = query
  const channel = { sender: 1, recipient: 2 }
  const second = { sender: 1, recipient: 3 }
  const meta = (first_full: bigint, first_free: bigint) =>
    write("Dmp", "DownwardMessageQueueMeta", [1], { first_full, first_free })
  const lazyDelete = (first: bigint, last: bigint, id = 1) =>
    write("Dmp", "DownwardMessageQueueLazyDelete", [id], [first, last])
  const page = (index: bigint, id = 1) =>
    write("Dmp", "DownwardMessageQueuePages", [id, index], {
      sent_at: 1,
      msg: new Uint8Array(),
    })
  const open = (msg_count: number, total_size: number, id = channel) =>
    write("Hrmp", "HrmpChannels", [id], {
      msg_count,
      total_size,
      max_capacity: 8,
      max_total_size: 100,
      max_message_size: 50,
      mqc_head: undefined,
      sender_deposit: 0n,
      recipient_deposit: 0n,
    })
  const ingress = (recipient: number, ...senders: number[]) =>
    write("Hrmp", "HrmpIngressChannelsIndex", [recipient], senders)
  const egress = (...recipients: number[]) =>
    write("Hrmp", "HrmpEgressChannelsIndex", [1], recipients)
  const messages = write(
    "Hrmp",
    "HrmpChannelContents",
    [channel],
    [
      { sent_at: 1, data: new Uint8Array([1]) },
      { sent_at: 2, data: new Uint8Array([2, 3]) },
    ],
  )
  const request = (id: typeof channel) =>
    write("Hrmp", "HrmpOpenChannelRequests", [id], {
      confirmed: false,
      _age: 0,
      sender_deposit: 0n,
      max_message_size: 50,
      max_capacity: 8,
      max_total_size: 100,
    })
  const requests = (...channels: (typeof channel)[]) =>
    write("Hrmp", "HrmpOpenChannelRequestsList", [], channels)
  const count = (id: number, value: number) =>
    write("Hrmp", "HrmpOpenChannelRequestCount", [id], value)
  f.expectOk([f.ready, lazyDelete(1n, 2n, 2), page(1n, 2)])
  expect(
    f.run([
      meta(5n, 7n),
      lazyDelete(4n, 5n),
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
    "missing active page, orphan page, invalid channel references and mismatched open requests",
  )
  f.expectOk([
    page(6n),
    remove(page(7n)),
    open(2, 3),
    ingress(2, 1),
    egress(2),
    requests(channel, second),
    request(second),
    count(1, 2),
    remove(count(2, 1)),
  ])
  expect(f.run([remove(lazyDelete(1n, 2n, 2))])[0]).toMatchSnapshot(
    "page orphaned by removing its lazy-delete range",
  )
  f.expectOk([lazyDelete(1n, 2n, 2)])
  expect(f.run([lazyDelete(4n, 3n, 3)])[0]).toMatchSnapshot(
    "reversed lazy-delete range",
  )
  f.expectOk([remove(lazyDelete(4n, 3n, 3))])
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
  f.expectOk([
    remove(orphanedContents),
    messages,
    open(2, 3),
    requests(channel, second),
  ])
  expect(f.run([count(2, 0)])[2]).toMatchSnapshot(
    "stale zero counter for a sender without requests",
  )
  f.expectOk([remove(count(2, 0))])
  expect(
    f.run([open(0, 0, second), ingress(2, 1, 1), ingress(3, 1), egress(3, 2)]),
  ).toMatchSnapshot("duplicate ingress and unsorted egress indexes")
  f.expectOk([ingress(2, 1), egress(2, 3)])
  expect(f.run([meta(6n, 5n)])[0]).toMatchSnapshot(
    "reversed downward message range",
  )
  f.expectOk([
    meta(6n, 7n),
    lazyDelete(4n, 6n),
    open(0, 0),
    remove(messages),
    requests(second),
    remove(request(channel)),
    count(1, 1),
  ])
  const baseline = exampleConfig.knownIssues?.find(
    ({ checkId }) => checkId === "hrmp-open-requests",
  )?.fingerprint
  if (!baseline) throw new Error("Missing reviewed HRMP fingerprint")
  const counters = [
    [2000, 11],
    [2008, 1],
    [2025, 0],
    [2092, 16],
  ] as const
  const pending = counters.flatMap(([sender, actual]) =>
    Array.from({ length: actual }, (_, recipient) => ({ sender, recipient })),
  )
  const [firstPending] = pending
  if (!firstPending) throw new Error("Missing reviewed HRMP request")
  const reviewed = f.run([
    remove(count(1, 1)),
    remove(request(second)),
    requests(...pending),
    ...pending.map(request),
    ...counters.map(([sender, actual]) => count(sender, actual + 1)),
  ])[2]
  expect(reviewed).toMatchObject({ fingerprint: baseline })
  const changed = f.run([remove(count(2025, 1)), count(2026, 1)])[2]
  if (
    reviewed?.kind !== "evaluated" ||
    reviewed.status === "ok" ||
    changed?.kind !== "evaluated" ||
    changed.status === "ok"
  )
    throw new Error("Missing evaluated HRMP violation")
  expect(changed.message).toBe(reviewed.message)
  expect(changed.fingerprint).toBeDefined()
  expect(changed.fingerprint).not.toBe(baseline)
  expect(f.run([requests(...pending, firstPending)])[2]).not.toHaveProperty(
    "fingerprint",
  )
})

test("Relay staking forwarding validates complete validators and dense offence pages", async () => {
  using f = await fixture(relayGenesis, stakingForwarding)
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
  f.expectOk([f.ready])
  expect(
    f.run([
      validators(f.address(2), f.address(1), f.address(1)),
      cursor(2),
      page(0),
      page(2),
    ]),
  ).toMatchSnapshot("unordered validator set and missing offence page")
  f.expectOk([validators(f.address(1), f.address(2)), page(1)])
  expect(f.run([remove(page(2))])[1]).toMatchSnapshot(
    "cursor points beyond the last page",
  )
  f.expectOk([cursor(1)])
  f.expectOk([
    cursor(0),
    remove(page(1)),
    remove(page(0)),
    remove(validators()),
  ])
})

test("BEEFY authority roots follow activation and ordered current and queued sets", async () => {
  using f = await fixture(relayGenesis, {
    beefyMmrAuthorityRoots: relayMmr.beefyMmrAuthorityRoots,
  })
  const write = f.rows(query)
  const { Beefy, BeefyMmrLeaf } = query
  const activation = f.row(
    f.key("Beefy", "GenesisBlock"),
    Uint8Array.of(1, 10, 0, 0, 0), // Some(10u32)
  )
  const height = (block: number) => write("System", "Number", [], block)
  const set = (id: bigint) => write("Beefy", "ValidatorSetId", [], id)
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

  f.expectOk([f.ready, activation, height(9)])
  f.expectOk([
    height(10),
    set(7n),
    keys("Authorities", first, second, third),
    keys("NextAuthorities", first),
    commitment("BeefyAuthorities", 7n, 3, root3),
    commitment("BeefyNextAuthorities", 8n, 1, root1),
  ])
  expect(
    f.run([
      keys("Authorities", second, first, third),
      commitment("BeefyNextAuthorities", 9n, 1, root1),
    ]),
  ).toMatchSnapshot("reordered active keys and a mismatched queued set ID")
  f.expectOk([
    height(11),
    set(8n),
    keys("Authorities", first),
    keys("NextAuthorities", toHex(new Uint8Array(33))),
    commitment("BeefyAuthorities", 8n, 1, root1),
    commitment("BeefyNextAuthorities", 9n, 1, sentinel),
  ])
  f.expectOk([height(12)])
})

test("pending candidates use the current scheduling session through timeout and rotation", async () => {
  using f = await fixture(relayGenesis, { paraPendingAvailability })
  const { current, stored } = sessionRows(f)
  const write = f.rows(query)
  const pending = (core: number, backing_group: number, para_id = 1000) =>
    write(
      "ParaInclusion",
      "V1",
      [1000],
      [
        {
          core,
          backing_group,
          hash: relayGenesis,
          descriptor: {
            para_id,
            relay_parent: relayGenesis,
            version: 2,
            core_index: core,
            session_index: 7,
            scheduling_session_offset: 1,
            reserved1: "0x000000000000000000000000000000000000000000000000",
            persisted_validation_data_hash: relayGenesis,
            pov_hash: relayGenesis,
            erasure_root: relayGenesis,
            scheduling_parent: relayGenesis,
            reserved2: relayGenesis,
            para_head: relayGenesis,
            validation_code_hash: relayGenesis,
          },
          commitments: {
            new_validation_code: undefined,
            upward_messages: [],
            horizontal_messages: [],
            head_data: new Uint8Array(),
            processed_downward_messages: 0,
            hrmp_watermark: 0,
          },
          availability_votes: [],
          backers: [],
          relay_parent_number: 10,
          backed_in_number: 12,
        },
      ],
    )
  const groups = [
    [0, 1],
    [2, 3],
  ]
  const error = [{ status: "error", details: { session: 8 } }]
  expect(
    f.run([f.ready, current(8), stored(7, groups), pending(1, 0)]),
  ).toMatchObject(error)
  const scans = f.runner.sdk.counters.prefixScans
  f.expectOk([stored(8, groups)])
  for (const invalid of [pending(2, 0), pending(0, 2), pending(0, 1, 2000)])
    expect(f.run([invalid])).toMatchObject(error)
  f.expectOk([remove(pending(1, 0))])
  f.expectOk([pending(0, 1)])
  f.expectOk([current(9), stored(9, [[0, 1]]), remove(pending(0, 1))])
  f.expectOk([pending(0, 0)])
  expect(f.run([current(10)])).toMatchObject([
    { status: "error", details: { session: 10 } },
  ])
  expect(f.runner.sdk.counters.prefixScans).toBe(scans)
})
