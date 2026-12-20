import { expect, test } from "bun:test"
import { getTypedCodecs } from "polkadot-api"
import { people } from "../../.papi/descriptors/dist/index.js"
import * as identity from "../../checks/people/identity.ts"
import * as individuality from "../../checks/people/individuality.ts"
import { assetHolderChecks } from "../../checks/shared/asset-holder.ts"
import {
  peopleGenesis,
  relayGenesis,
} from "../../src/chain/polkadot-genesis.ts"
import { fixture, ok, remove } from "./polkadot-fixture.ts"

const { query } = await getTypedCodecs(people)

const noIdentityData = { type: "None", value: undefined } as const

test("People asset holds distinguish nested reason variants", async () => {
  const { assetHolderAmounts, assetHolderReasons } =
    assetHolderChecks(peopleGenesis)
  using f = await fixture(peopleGenesis, {
    assetHolderAmounts,
    assetHolderReasons,
  })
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
  f.expectOk([
    f.ready,
    f.row(
      key,
      query.AssetsHolder.Holds.value.enc([
        { id: wrapped, amount: 1n },
        { id: load, amount: 2n },
      ]),
    ),
  ])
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
  f.expectOk([f.row(key, null)])
})

test("identity checks reconcile sub-accounts and username owners through changes", async () => {
  using f = await fixture(peopleGenesis, {
    identitySubAccounts: identity.identitySubAccounts,
    identityUsernameReferences: identity.identityUsernameReferences,
  })
  const write = f.rows(query)

  const [parent, child, other] = [f.address(1), f.address(2), f.address(3)]
  const name = new Uint8Array([0x61])
  const provider = { type: "Allocation", value: undefined } as const
  const superOf = write(
    "Identity",
    "SuperOf",
    [child],
    [parent, noIdentityData],
  )
  const subsOf = (accounts: string[]) =>
    write("Identity", "SubsOf", [parent], [0n, accounts])
  const assignment = write("Identity", "UsernameInfoOf", [name], {
    owner: parent,
    provider,
  })
  const pending = write(
    "Identity",
    "PendingUsernames",
    [name],
    [parent, 5, provider],
  )
  const unbinding = write("Identity", "UnbindingUsernames", [name], 7)
  const primary = (account: string) =>
    write("Identity", "UsernameOf", [account], name)
  f.expectOk([f.ready, pending])
  expect(f.run([superOf, unbinding, primary(other)])).toMatchSnapshot(
    "missing reverse sub-account and username assignments",
  )
  expect(f.run([assignment, subsOf([child, other])])).toMatchSnapshot(
    "wrong sub-account parent and pending username with wrong primary owner",
  )
  f.expectOk([
    subsOf([child, child]),
    remove(pending),
    remove(primary(other)),
    primary(parent),
  ])
  expect(f.run([remove(superOf)])[0]).toMatchSnapshot(
    "missing sub-account parent",
  )
  f.expectOk([
    remove(subsOf([child])),
    remove(assignment),
    remove(unbinding),
    remove(primary(parent)),
  ])
})

test("identity registrations keep judgements ordered and reserve their deposits and fees", async () => {
  using f = await fixture(peopleGenesis, {
    identityDepositsCovered: identity.identityDepositsCovered,
    identityJudgementOrder: identity.identityJudgementOrder,
  })
  const write = f.rows(query)
  const owner = f.address(1)
  const child = f.address(2)
  const registrationDeposit = 40n
  const subDeposit = 15n
  const fee = 5n
  const registrars = [3, 4] as const
  const knownGood = { type: "KnownGood", value: undefined } as const
  const registration = (
    pendingFee: bigint | null,
    [first, second]: readonly [number, number] = registrars,
  ) =>
    write("Identity", "IdentityOf", [owner], {
      deposit: registrationDeposit,
      judgements: [
        [
          first,
          pendingFee === null
            ? knownGood
            : { type: "FeePaid", value: pendingFee },
        ],
        [second, knownGood],
      ],
      info: {
        display: noIdentityData,
        legal: noIdentityData,
        web: noIdentityData,
        matrix: noIdentityData,
        email: noIdentityData,
        pgp_fingerprint: undefined,
        image: noIdentityData,
        twitter: noIdentityData,
        github: noIdentityData,
        discord: noIdentityData,
      },
    })
  const sub = write("Identity", "SubsOf", [owner], [subDeposit, [child]])
  const reserved = (id: number, amount: bigint) =>
    f.account(id, [1, 0, 0, { reserved: amount }])
  const total = registrationDeposit + subDeposit + fee
  const withoutFee = total - fee
  f.expectOk([f.ready, registration(fee), sub, reserved(1, total)])
  const scans = f.runner.sdk.counters.prefixScans
  const [first, second] = registrars
  for (const order of [
    [second, first],
    [second, second],
  ] as const)
    expect(f.run([registration(fee, order)])).toMatchSnapshot(
      `registrar order ${order.join(", ")}`,
    )
  expect(
    f.run([registration(fee), reserved(1, withoutFee), reserved(2, total)]),
  ).toMatchObject([
    {
      status: "error",
      details: {
        count: 1,
        accounts: [
          {
            account: owner,
            identity: String(registrationDeposit),
            fees: String(fee),
            subs: String(subDeposit),
            required: String(total),
            reserved: String(withoutFee),
          },
        ],
      },
    },
    ok,
  ])
  const confirmed = registration(null)
  f.expectOk([confirmed])
  expect(f.run([reserved(1, 0n)])).toMatchObject([
    { status: "error", details: { count: 1 } },
    ok,
  ])
  expect(f.run([remove(confirmed), remove(reserved(1, 0n))])).toMatchObject([
    {
      status: "error",
      details: {
        count: 1,
        accounts: [
          {
            account: owner,
            identity: "0",
            fees: "0",
            subs: String(subDeposit),
            required: String(subDeposit),
            reserved: "0",
          },
        ],
      },
    },
    ok,
  ])
  f.expectOk([remove(sub)])
  expect(f.runner.sdk.counters.prefixScans).toBe(scans)
})

test("People checks reconcile Coinage assets, counted keys and uploaded chunk pages", async () => {
  using f = await fixture(peopleGenesis, individuality)
  const write = f.rows(query)

  const ring = { type: "R2e9", value: undefined } as const
  const asset = (parents: number) => ({
    parents,
    interior: { type: "Here", value: undefined } as const,
  })
  const definition = (id: number, parents: number) =>
    write("Coinage", "Instances", [id], {
      asset_id: asset(parents),
      asset_unit: 1n,
      mode: { type: "Sufficient", value: undefined },
      current_load_deposit: undefined,
      old_load_deposit: undefined,
      creator: undefined,
    })
  const link = (id: number, parents: number) =>
    write("Coinage", "AssetToInstance", [asset(parents), id], null)
  const keyRow = write("People", "Keys", [peopleGenesis], 2n)
  const count = (number: number) =>
    write("People", "CounterForKeys", [], number)
  const page = write(
    "ChunksManager",
    "Chunks",
    [ring, 0],
    [`0x${"11".repeat(96)}`],
  )
  const commitment = (index: number) =>
    write("ChunksManager", "ChunkPageHashes", [ring, index], relayGenesis)
  const beforeInitialization = {
    ...f.runtime,
    installed: { ...f.runtime.installed, specVersion: 2_005_000 },
  }
  expect(f.run([], beforeInitialization)[0]).toMatchObject({
    kind: "unsupported",
  })
  f.expectOk([f.ready, commitment(1)])
  expect(f.run([definition(1, 0), link(1, 1), keyRow, page])).toMatchSnapshot(
    "mismatched Coinage asset, uncounted key and uncommitted page",
  )
  f.expectOk([remove(link(1, 1)), link(1, 0), count(1), commitment(0)])
  f.expectOk([definition(2, 0), link(2, 0)])
  expect(
    f.run([remove(definition(2, 0)), remove(keyRow), remove(commitment(0))]),
  ).toMatchSnapshot(
    "orphaned asset index, stale key counter and missing page commitment",
  )
  f.expectOk([remove(link(2, 0)), count(0), remove(page)])
})

test("a username deposit does not identify the payer after a suffix changes hands", async () => {
  using f = await fixture(peopleGenesis, {
    identityUsernameReferences: identity.identityUsernameReferences,
    identityDepositsCovered: identity.identityDepositsCovered,
  })
  const write = f.rows(query)

  const name = new TextEncoder().encode("user.dot")
  const suffix = new TextEncoder().encode("dot")
  const owner = f.address(1)
  const provider = { type: "AuthorityDeposit", value: 15n } as const
  const authority = (account_id: string) =>
    write("Identity", "AuthorityOf", [suffix], { account_id, allocation: 0 })
  const pending = write(
    "Identity",
    "PendingUsernames",
    [name],
    [owner, 20, provider],
  )
  const assigned = write("Identity", "UsernameInfoOf", [name], {
    owner,
    provider,
  })
  const original = authority(f.address(2))
  f.expectOk([
    f.ready,
    original,
    f.account(2, [1, 0, 0, { reserved: 15n }]),
    pending,
  ])
  f.expectOk([remove(pending), assigned])
  f.expectOk([remove(original)])
  f.expectOk([authority(f.address(3))])
  f.expectOk([remove(assigned)])
})
