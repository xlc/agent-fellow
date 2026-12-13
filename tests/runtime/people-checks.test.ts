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
    identityJudgementOrder: identity.identityJudgementOrder,
    identitySubAccounts: identity.identitySubAccounts,
    identityUsernameReferences: identity.identityUsernameReferences,
  })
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
})

test("identity judgements require strictly increasing registrar indices", async () => {
  using f = await fixture(peopleGenesis, {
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
  expect(f.run([f.ready, registration([2, 5])])).toEqual([ok])
  expect(f.run([registration([5, 2])])).toMatchSnapshot("unsorted judgements")
  expect(f.run([registration([5, 5])])).toMatchSnapshot("duplicate registrar")
  expect(f.run([remove(registration([]))])).toEqual([ok])
})

test("identity reserves cover registrations, pending fees and sub-account deposits by owner", async () => {
  using f = await fixture(peopleGenesis, {
    identityDepositsCovered: identity.identityDepositsCovered,
  })
  const { query } = await getTypedCodecs(people)
  const owner = f.address(1)
  const child = f.address(2)
  const data = { type: "None", value: undefined } as const
  const registration = (fee: bigint | null) =>
    f.row(
      f.key("Identity", "IdentityOf", owner),
      query.Identity.IdentityOf.value.enc({
        deposit: 40n,
        judgements: [
          [
            3,
            fee === null
              ? { type: "KnownGood", value: undefined }
              : { type: "FeePaid", value: fee },
          ],
          [4, { type: "KnownGood", value: undefined }],
        ],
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
  const sub = f.row(
    f.key("Identity", "SubsOf", owner),
    query.Identity.SubsOf.value.enc([15n, [child]]),
  )
  const reserved = (id: number, amount: bigint) =>
    f.account(id, [1, 0, 0, { reserved: amount }])
  expect(f.run([f.ready, registration(5n), sub, reserved(1, 60n)])).toEqual([
    ok,
  ])
  const scans = f.runner.sdk.counters.prefixScans
  expect(f.run([reserved(1, 55n), reserved(2, 60n)])).toMatchObject([
    {
      status: "error",
      details: {
        count: 1,
        accounts: [
          {
            account: owner,
            identity: "40",
            fees: "5",
            subs: "15",
            required: "60",
            reserved: "55",
          },
        ],
      },
    },
  ])
  expect(f.run([registration(null)])).toEqual([ok])
  expect(f.run([reserved(1, 0n)])).toMatchObject([
    { status: "error", details: { count: 1 } },
  ])
  expect(
    f.run([remove(registration(null)), remove(reserved(1, 0n))]),
  ).toMatchObject([
    {
      status: "error",
      details: {
        count: 1,
        accounts: [
          {
            account: owner,
            identity: "0",
            fees: "0",
            subs: "15",
            required: "15",
            reserved: "0",
          },
        ],
      },
    },
  ])
  expect(f.run([remove(sub)])).toEqual([ok])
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
