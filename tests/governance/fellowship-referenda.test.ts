import { expect, test } from "bun:test"
import { getDynamicBuilder, getLookupFn } from "@polkadot-api/metadata-builders"
import {
  AccountId,
  decAnyMetadata,
  unifyMetadata,
} from "@polkadot-api/substrate-bindings"
import { collectivesGenesis } from "../../src/chain/polkadot-genesis.ts"
import { toHex } from "../../src/chain/rpc.ts"
import { fellowshipReferenda } from "../../src/governance/fellowship-referenda.ts"
import {
  callIdentity,
  selectReferendum,
} from "../../src/governance/referenda.ts"
import { retention, rpcFixture, voter } from "./fixtures.ts"

// ReferendumInfoFor[682] and [703] at Collectives block 10,290,584, reindexed in a two-page fixture.
const lookup =
  "0x0020003e1602a99616ae8b525f29b8c9ce2b28966ecbded3bd5e72a34efb30b92265b146799f240000000164000000540a9b00eec4bd650a277342ebba0954ac786df2623bd6a9d6d3e69b484482336c549f790000000000000000000000000000000001eec4bd650a277342ebba0954ac786df2623bd6a9d6d3e69b484482336c549f7900743ba40b0000000000000000000000015e0a9b0000040000000900000000000000000195dd9d0095dd9d0000000000"
const inline =
  "0x000b003e0901903f030c9b3e6a2fd9858cb1b14ebd3187f4418b40d7a1696e9562fd5db42e1343931e0100016400000098059d00ccd87fa65729f7bdaa8305581a7a499aa24c118e83f5714152c0e22617c6fc630000000000000000000000000000000001ccd87fa65729f7bdaa8305581a7a499aa24c118e83f5714152c0e22617c6fc6300743ba40b00000000000000000000000198059d0000010000000100000000000000000199059d0099059d0000000000"
const { block, index, ...terms } = retention
const proposal = { genesis: collectivesGenesis, ...terms } as const
const metadata = await Bun.file(
  new URL("../fixtures/runtime/collectives-referenda.scale", import.meta.url),
).bytes()
const builder = getDynamicBuilder(
  getLookupFn(unifyMetadata(decAnyMetadata(metadata))),
)

function pinnedState() {
  const state = new Map<string, string>()
  let partial = false
  const rpc = rpcFixture((method, params) => {
    if (method === "chainSpec_v1_genesisHash") return collectivesGenesis
    if (method === "state_getMetadata") {
      expect(params).toEqual([block])
      return toHex(metadata)
    }
    expect(params[1]).toBe(block)
    if (method === "state_getStorage")
      return state.get(String(params[0])) ?? null
    if (method === "state_queryStorageAt") {
      const keys = params[0] as string[]
      const changes = keys
        .map((key, i) => [
          key,
          keys.length === 1 ? inline : i === 0 ? lookup : null,
        ])
        .reverse()
      if (partial && keys.length === 1) changes.pop()
      return [{ block, changes }]
    }
    throw new Error(method)
  })
  const signal = AbortSignal.timeout(2000)
  return {
    ...rpc,
    state,
    signal,
    view: () => fellowshipReferenda(rpc.client, block, signal),
    omitLastRow() {
      partial = true
    },
  }
}

test("complete pinned pages decode the deployed inline and lookup terms and reject partial responses", async () => {
  using fixture = pinnedState()
  const { signal, state } = fixture
  const count = builder
    .buildStorage("FellowshipReferenda", "ReferendumCount")
    .keys.enc()
  state.set(count, "0x81000000")
  const preimageKey =
    "0xd8f314b7f4e6b095f0f8ee4656a448257c7dda85c9c297999fd02215e8c8f9dea99616ae8b525f29b8c9ce2b28966ecbded3bd5e72a34efb30b92265b146799f24000000"
  const preimageBytes =
    "0x3f0a4c260b3a7196660071ca1b27e79bf234cb7efaa125300a696a0a42ee686b17340200" as const
  state.set(preimageKey, `0x90${preimageBytes.slice(2)}`)
  const view = await fixture.view()
  const identity = callIdentity(preimageBytes)
  expect(await view.preimage(identity, signal)).toBe(preimageBytes)
  state.delete(preimageKey)
  expect(await view.preimage(identity, signal)).toBeNull()
  state.set(preimageKey, "0x080102")
  await expect(
    view.preimage(identity, signal),
  ).rejects.toThrowErrorMatchingSnapshot()
  expect(await Array.fromAsync(view.pages(signal))).toMatchSnapshot(
    "lookup and inline pages",
  )
  fixture.omitLastRow()
  await expect(
    selectReferendum(proposal, view, view, true, signal),
  ).rejects.toThrowErrorMatchingSnapshot()
  state.set(count, "0x8100000000")
  await expect(
    Array.fromAsync(view.pages(signal)),
  ).rejects.toThrowErrorMatchingSnapshot()
})

test("the selected poll checks its terms, deposit, member rank and recorded vote at one hash", async () => {
  using fixture = pinnedState()
  const { signal, state } = fixture
  const polls = builder.buildStorage("FellowshipReferenda", "ReferendumInfoFor")
  const record = polls.keys.enc(index)
  const member = builder
    .buildStorage("FellowshipCollective", "Members")
    .keys.enc(voter)
  const voting = builder.buildStorage("FellowshipCollective", "Voting")
  const vote = voting.keys.enc(index, voter)
  state.set(record, inline)
  state.set(member, "0x0300")
  const view = await fixture.view()
  const inspect = () => view.poll(index, proposal, voter, signal)
  const base = {
    kind: "ongoing",
    needsDecisionDeposit: false,
    votable: true,
    vote: null,
  } as const
  expect(await inspect()).toEqual(base)
  state.set(vote, toHex(voting.value.enc({ type: "Nay", value: 1 })))
  expect(
    await view.poll(index, proposal, toHex(AccountId().enc(voter)), signal),
  ).toEqual({ ...base, vote: "nay" })
  state.set(member, "0x0200")
  expect(await inspect()).toMatchObject({ votable: false })
  state.delete(member)
  expect(await inspect()).toMatchObject({ votable: false })
  const ongoing = polls.value.dec(inline)
  ongoing.value.decision_deposit.amount = 0n
  state.set(record, toHex(polls.value.enc(ongoing)))
  expect(await inspect()).toMatchObject({ needsDecisionDeposit: false })
  ongoing.value.decision_deposit = undefined
  state.set(record, toHex(polls.value.enc(ongoing)))
  expect(await inspect()).toMatchObject({ needsDecisionDeposit: true })
  expect(
    await view.poll(index, { ...proposal, call: "0x0102" }, voter, signal),
  ).toEqual({ kind: "replaced" })
  ongoing.value.track = 99
  state.set(record, toHex(polls.value.enc(ongoing)))
  await expect(
    view.poll(index, { ...proposal, track: 99 }, voter, signal),
  ).rejects.toThrowErrorMatchingSnapshot()
  state.set(record, "0x0192a216000000")
  expect(await inspect()).toEqual({ kind: "closed" })
  state.delete(record)
  await expect(inspect()).rejects.toThrowErrorMatchingSnapshot()
})

test("a delegate has an exclusive immediate type only with one zero-delay grant from the selected owner", async () => {
  const owner = "16a357f5Sxab3V2ne4emGQvqJaCLeYpTMx3TCjnQhmJQ71DX"
  const delegate = "13TRAXTALwNp5vApqwiE74fg8G8ypMyaF9TxRfs4RwrCwxUE"
  using fixture = pinnedState()
  const { signal, state } = fixture
  const view = await fixture.view()
  const inspect = () =>
    view.delegation(toHex(AccountId().enc(owner)), delegate, signal)
  const proxies = builder.buildStorage("Proxy", "Proxies")
  const key = proxies.keys.enc(owner)
  const grant = { delegate, proxy_type: { type: "Fellowship" }, delay: 0 }
  const unrelated = { ...grant, delegate: owner, proxy_type: { type: "Any" } }
  const set = (...entries: (typeof grant)[]) =>
    state.set(key, toHex(proxies.value.enc([entries, 0n])))
  expect(await inspect()).toMatchSnapshot("no grants")
  set(unrelated, grant)
  expect(await inspect()).toMatchSnapshot("exclusive immediate grant")
  set({ ...grant, delay: 1 })
  expect(await inspect()).toMatchSnapshot("delayed grant")
  set(grant, { ...grant, proxy_type: { type: "Any" } })
  expect(await inspect()).toMatchSnapshot("multiple grants")
  expect((await view.delegation(delegate, owner, signal)).grants).toEqual([])
  state.set(key, "0x01")
  await expect(inspect()).rejects.toThrow()
})
