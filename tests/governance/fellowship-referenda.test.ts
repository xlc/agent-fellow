import { expect, test } from "bun:test"
import { getDynamicBuilder, getLookupFn } from "@polkadot-api/metadata-builders"
import {
  AccountId,
  decAnyMetadata,
  unifyMetadata,
} from "@polkadot-api/substrate-bindings"
import { createClient } from "@polkadot-api/substrate-client"
import { collectivesGenesis } from "../../src/chain/polkadot-genesis.ts"
import { toHex } from "../../src/chain/rpc.ts"
import { fellowshipReferenda } from "../../src/governance/fellowship-referenda.ts"
import {
  callIdentity,
  selectReferendum,
} from "../../src/governance/referenda.ts"

// ReferendumInfoFor[682] and [703] at Collectives block 10,290,584, reindexed in a two-page fixture.
const lookup =
  "0x0020003e1602a99616ae8b525f29b8c9ce2b28966ecbded3bd5e72a34efb30b92265b146799f240000000164000000540a9b00eec4bd650a277342ebba0954ac786df2623bd6a9d6d3e69b484482336c549f790000000000000000000000000000000001eec4bd650a277342ebba0954ac786df2623bd6a9d6d3e69b484482336c549f7900743ba40b0000000000000000000000015e0a9b0000040000000900000000000000000195dd9d0095dd9d0000000000"
const inline =
  "0x000b003e0901903f030c9b3e6a2fd9858cb1b14ebd3187f4418b40d7a1696e9562fd5db42e1343931e0100016400000098059d00ccd87fa65729f7bdaa8305581a7a499aa24c118e83f5714152c0e22617c6fc630000000000000000000000000000000001ccd87fa65729f7bdaa8305581a7a499aa24c118e83f5714152c0e22617c6fc6300743ba40b00000000000000000000000198059d0000010000000100000000000000000199059d0099059d0000000000"
const block =
  "0x124cf95ba231b8ccdfc3f00f14ab18fa7ebfb18b0f4ca2247c290c1819bd0749"
const call =
  "0x3f030c9b3e6a2fd9858cb1b14ebd3187f4418b40d7a1696e9562fd5db42e1343931e0100"
test("complete pinned pages decode the deployed inline and lookup terms and reject partial responses", async () => {
  const metadata = toHex(
    await Bun.file(
      new URL(
        "../fixtures/runtime/collectives-referenda.scale",
        import.meta.url,
      ),
    ).bytes(),
  )
  const preimageKey =
    "0xd8f314b7f4e6b095f0f8ee4656a448257c7dda85c9c297999fd02215e8c8f9dea99616ae8b525f29b8c9ce2b28966ecbded3bd5e72a34efb30b92265b146799f24000000"
  const preimageBytes =
    "0x3f0a4c260b3a7196660071ca1b27e79bf234cb7efaa125300a696a0a42ee686b17340200" as const
  let preimage: string | null =
    "0x903f0a4c260b3a7196660071ca1b27e79bf234cb7efaa125300a696a0a42ee686b17340200"
  let mode: "complete" | "partial" | "count" = "complete"
  const client = createClient((receive) => ({
    send({ id, method, params }) {
      if (id === undefined) return
      let result: unknown
      if (method === "chainSpec_v1_genesisHash") result = collectivesGenesis
      else if (method === "state_getMetadata") {
        expect(params).toEqual([block])
        result = metadata
      } else if (method === "state_getStorage") {
        expect(params?.[1]).toBe(block)
        if (params?.[0] === preimageKey) result = preimage
        else result = mode === "count" ? "0x8100000000" : "0x81000000"
      } else if (method === "state_queryStorageAt") {
        const [keys, h] = params as [string[], string]
        expect(h).toBe(block)
        const changes = keys
          .map((key, i) => [
            key,
            keys.length === 1 ? inline : i === 0 ? lookup : null,
          ])
          .reverse()
        if (mode === "partial" && keys.length === 1) changes.pop()
        result = [{ block, changes }]
      } else throw new Error(method)
      queueMicrotask(() => receive({ jsonrpc: "2.0", id, result }))
    },
    disconnect() {},
  }))
  try {
    const signal = AbortSignal.timeout(2000)
    const view = await fellowshipReferenda(client, block, signal)
    const identity = callIdentity(preimageBytes)
    expect(await view.preimage(identity, signal)).toBe(preimageBytes)
    preimage = null
    expect(await view.preimage(identity, signal)).toBeNull()
    preimage = "0x080102"
    await expect(
      view.preimage(identity, signal),
    ).rejects.toThrowErrorMatchingSnapshot()
    const pages = await Array.fromAsync(view.pages(signal))
    expect(pages).toEqual([
      {
        kind: "ongoing",
        rows: [
          {
            index: 0,
            track: 32,
            origin: "0x3e16",
            enactment: { kind: "after", blocks: 100 },
            call: {
              kind: "lookup",
              hash: "0xa99616ae8b525f29b8c9ce2b28966ecbded3bd5e72a34efb30b92265b146799f",
              length: 36,
            },
          },
        ],
      },
      {
        kind: "ongoing",
        rows: [
          {
            index: 128,
            track: 11,
            origin: "0x3e09",
            enactment: { kind: "after", blocks: 100 },
            call: { kind: "inline", bytes: call },
          },
        ],
      },
      { kind: "complete", blockHash: block },
    ])
    const proposal = {
      genesis: collectivesGenesis,
      call,
      origin: "0x3e09",
      enactment: { kind: "after", blocks: 100 },
      track: 11,
    } as const
    mode = "partial"
    await expect(
      selectReferendum(proposal, view, view, true, signal),
    ).rejects.toThrowErrorMatchingSnapshot()
    mode = "count"
    await expect(
      Array.fromAsync(view.pages(signal)),
    ).rejects.toThrowErrorMatchingSnapshot()
  } finally {
    client.destroy()
  }
})

async function pinnedState() {
  const metadata = await Bun.file(
    new URL("../fixtures/runtime/collectives-referenda.scale", import.meta.url),
  ).bytes()
  const builder = getDynamicBuilder(
    getLookupFn(unifyMetadata(decAnyMetadata(metadata))),
  )
  const state = new Map<string, string>()
  const runtime = {
    code: "0x94c5f0bab639b97b5b06a59bab8402309634a1d9a033f78fe29ad2c3cdaa0332",
  }
  const client = createClient((receive) => ({
    send({ id, method, params }) {
      if (id === undefined) return
      let result: unknown
      switch (method) {
        case "chainSpec_v1_genesisHash":
          result = collectivesGenesis
          break
        case "state_getMetadata":
          expect(params).toEqual([block])
          result = toHex(metadata)
          break
        case "state_getStorageHash":
          expect(params).toEqual(["0x3a636f6465", block])
          result = runtime.code
          break
        case "state_getStorage":
          expect(params?.[1]).toBe(block)
          result = state.get(String(params?.[0])) ?? null
          break
        default:
          throw new Error(method)
      }
      queueMicrotask(() => receive({ jsonrpc: "2.0", id, result }))
    },
    disconnect() {},
  }))
  return { client, builder, state, runtime }
}

test("the selected poll checks its terms, deposit, member rank and recorded vote at one hash", async () => {
  const voter = "1682A5hxfiS1Kn1jrUnMYv14T9EuEnsgnBbujGfYbeEbSK3w"
  const { client, builder, state, runtime } = await pinnedState()
  const polls = builder.buildStorage("FellowshipReferenda", "ReferendumInfoFor")
  const record = polls.keys.enc(703)
  const member = builder
    .buildStorage("FellowshipCollective", "Members")
    .keys.enc(voter)
  const voting = builder.buildStorage("FellowshipCollective", "Voting")
  const vote = voting.keys.enc(703, voter)
  state.set(record, inline)
  state.set(member, "0x0300")
  try {
    const signal = AbortSignal.timeout(2000)
    const view = await fellowshipReferenda(client, block, signal)
    const proposal = {
      genesis: collectivesGenesis,
      track: 11,
      origin: "0x3e09",
      call,
      enactment: { kind: "after", blocks: 100 },
    } as const
    const inspect = () => view.poll(703, proposal, voter, signal)
    const base = {
      kind: "ongoing",
      needsDecisionDeposit: false,
      votable: true,
      vote: null,
    } as const
    expect(await inspect()).toEqual(base)
    state.set(vote, toHex(voting.value.enc({ type: "Nay", value: 1 })))
    expect(
      await view.poll(703, proposal, toHex(AccountId().enc(voter)), signal),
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
      await view.poll(703, { ...proposal, call: "0x0102" }, voter, signal),
    ).toEqual({ kind: "replaced" })
    runtime.code = collectivesGenesis
    await expect(inspect()).rejects.toThrowErrorMatchingSnapshot()
    state.set(record, "0x0192a216000000")
    expect(await inspect()).toEqual({ kind: "closed" })
    state.delete(record)
    await expect(inspect()).rejects.toThrowErrorMatchingSnapshot()
  } finally {
    client.destroy()
  }
})

test("a delegate has an exclusive immediate type only with one zero-delay grant from the selected owner", async () => {
  const owner = "16a357f5Sxab3V2ne4emGQvqJaCLeYpTMx3TCjnQhmJQ71DX"
  const delegate = "13TRAXTALwNp5vApqwiE74fg8G8ypMyaF9TxRfs4RwrCwxUE"
  const { client, builder, state } = await pinnedState()
  try {
    const signal = AbortSignal.timeout(2000)
    const view = await fellowshipReferenda(client, block, signal)
    const inspect = () =>
      view.delegation(toHex(AccountId().enc(owner)), delegate, signal)
    const proxies = builder.buildStorage("Proxy", "Proxies")
    const key = proxies.keys.enc(owner)
    const grant = { delegate, proxy_type: { type: "Fellowship" }, delay: 0 }
    const unrelated = { ...grant, delegate: owner, proxy_type: { type: "Any" } }
    const set = (...entries: (typeof grant)[]) =>
      state.set(key, toHex(proxies.value.enc([entries, 0n])))
    expect(await inspect()).toEqual({
      grants: [],
      exclusiveImmediateType: null,
    })
    set(unrelated, grant)
    expect(await inspect()).toEqual({
      grants: [{ type: "Fellowship", delay: 0 }],
      exclusiveImmediateType: "Fellowship",
    })
    set({ ...grant, delay: 1 })
    expect(await inspect()).toEqual({
      grants: [{ type: "Fellowship", delay: 1 }],
      exclusiveImmediateType: null,
    })
    set(grant, { ...grant, proxy_type: { type: "Any" } })
    expect(await inspect()).toEqual({
      grants: [
        { type: "Fellowship", delay: 0 },
        { type: "Any", delay: 0 },
      ],
      exclusiveImmediateType: null,
    })
    expect((await view.delegation(delegate, owner, signal)).grants).toEqual([])
    state.set(key, "0x01")
    await expect(inspect()).rejects.toThrow()
  } finally {
    client.destroy()
  }
})
