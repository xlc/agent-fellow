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

const noIdentityData = { type: "None", value: undefined } as const

test("People asset holds distinguish nested reason variants", async () => {
  const { assetHolderAmounts, assetHolderReasons } =
    assetHolderChecks(peopleGenesis)
  using f = await fixture(peopleGenesis, {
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
  ).toEqual(Array(2).fill(ok))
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
  expect(f.run([f.row(key, null)])).toEqual(Array(2).fill(ok))
})

test("identity checks reconcile sub-accounts and username owners through changes", async () => {
  using f = await fixture(peopleGenesis, {
    identitySubAccounts: identity.identitySubAccounts,
    identityUsernameReferences: identity.identityUsernameReferences,
  })
  const { query } = await getTypedCodecs(people)
  const { Identity } = query
  const [parent, child, other] = [f.address(1), f.address(2), f.address(3)]
  const name = new Uint8Array([0x61])
  const provider = { type: "Allocation", value: undefined } as const
  const superOf = f.row(
    f.key("Identity", "SuperOf", child),
    Identity.SuperOf.value.enc([parent, noIdentityData]),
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
  expect(f.run([f.ready, pending])).toEqual([ok, ok])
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
  ).toEqual([ok, ok])
  expect(f.run([remove(superOf)])[0]).toMatchSnapshot(
    "missing sub-account parent",
  )
  expect(
    f.run([
      remove(subsOf([child])),
      remove(assignment),
      remove(unbinding),
      remove(primary(parent)),
    ]),
  ).toEqual([ok, ok])
})

test("identity registrations keep judgements ordered and reserve their deposits and fees", async () => {
  using f = await fixture(peopleGenesis, {
    identityDepositsCovered: identity.identityDepositsCovered,
    identityJudgementOrder: identity.identityJudgementOrder,
  })
  const { query } = await getTypedCodecs(people)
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
    f.row(
      f.key("Identity", "IdentityOf", owner),
      query.Identity.IdentityOf.value.enc({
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
      }),
    )
  const sub = f.row(
    f.key("Identity", "SubsOf", owner),
    query.Identity.SubsOf.value.enc([subDeposit, [child]]),
  )
  const reserved = (id: number, amount: bigint) =>
    f.account(id, [1, 0, 0, { reserved: amount }])
  const total = registrationDeposit + subDeposit + fee
  const withoutFee = total - fee
  expect(f.run([f.ready, registration(fee), sub, reserved(1, total)])).toEqual([
    ok,
    ok,
  ])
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
  expect(f.run([confirmed])).toEqual([ok, ok])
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
  expect(f.run([remove(sub)])).toEqual([ok, ok])
  expect(f.runner.sdk.counters.prefixScans).toBe(scans)
})

test("People checks reconcile Coinage assets, counted keys and uploaded chunk pages", async () => {
  using f = await fixture(peopleGenesis, individuality)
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
  const okResults = Array(3).fill(ok)
  const beforeInitialization = {
    ...f.runtime,
    installed: { ...f.runtime.installed, specVersion: 2_005_000 },
  }
  expect(f.run([], beforeInitialization)[0]).toMatchObject({
    kind: "unsupported",
  })
  expect(f.run([f.ready, commitment(1)])).toEqual(okResults)
  expect(f.run([definition(1, 0), link(1, 1), keyRow, page])).toMatchSnapshot(
    "mismatched Coinage asset, uncounted key and uncommitted page",
  )
  expect(
    f.run([remove(link(1, 1)), link(1, 0), count(1), commitment(0)]),
  ).toEqual(okResults)
  expect(f.run([definition(2, 0), link(2, 0)])).toEqual(okResults)
  expect(
    f.run([remove(definition(2, 0)), remove(keyRow), remove(commitment(0))]),
  ).toMatchSnapshot(
    "orphaned asset index, stale key counter and missing page commitment",
  )
  expect(f.run([remove(link(2, 0)), count(0), remove(page)])).toEqual(okResults)
})

test("a username deposit does not identify the payer after a suffix changes hands", async () => {
  using f = await fixture(peopleGenesis, {
    identityUsernameReferences: identity.identityUsernameReferences,
    identityDepositsCovered: identity.identityDepositsCovered,
  })
  const {
    query: { Identity },
  } = await getTypedCodecs(people)
  const name = new TextEncoder().encode("user.dot")
  const suffix = new TextEncoder().encode("dot")
  const owner = f.address(1)
  const provider = { type: "AuthorityDeposit", value: 15n } as const
  const authority = (account_id: string) =>
    f.row(
      f.key("Identity", "AuthorityOf", suffix),
      Identity.AuthorityOf.value.enc({ account_id, allocation: 0 }),
    )
  const pending = f.row(
    f.key("Identity", "PendingUsernames", name),
    Identity.PendingUsernames.value.enc([owner, 20, provider]),
  )
  const assigned = f.row(
    f.key("Identity", "UsernameInfoOf", name),
    Identity.UsernameInfoOf.value.enc({ owner, provider }),
  )
  const original = authority(f.address(2))
  expect(
    f.run([
      f.ready,
      original,
      f.account(2, [1, 0, 0, { reserved: 15n }]),
      pending,
    ]),
  ).toEqual([ok, ok])
  expect(f.run([remove(pending), assigned])).toEqual([ok, ok])
  expect(f.run([remove(original)])).toEqual([ok, ok])
  expect(f.run([authority(f.address(3))])).toEqual([ok, ok])
  expect(f.run([remove(assigned)])).toEqual([ok, ok])
})
