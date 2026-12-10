import { expect, test } from "bun:test"
import { createClient } from "@polkadot-api/substrate-client"
import { toHex } from "../../src/chain/rpc.ts"
import {
  collectivesGenesis,
  fellowshipReferenda,
} from "../../src/governance/fellowship-referenda.ts"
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
    await expect(view.preimage(identity, signal)).rejects.toThrow(
      "hash or length",
    )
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
    ).rejects.toThrow("page")
    mode = "count"
    await expect(Array.fromAsync(view.pages(signal))).rejects.toThrow(
      "Invalid SCALE",
    )
  } finally {
    client.destroy()
  }
})
