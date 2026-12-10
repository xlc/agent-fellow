import { expect, test } from "bun:test"
import { createClient } from "@polkadot-api/substrate-client"
import { finalizedBlocks } from "../../src/governance/history.ts"
import { RpcFixture } from "../chain/rpc-fixture.ts"

test("a pruned body preserves verified ancestry and a history view stays at its opening finality", async () => {
  const node = new RpcFixture()
  const tip = node.block(2, node.base)
  const header = {
    parentHash: tip.parentHash,
    stateRoot: tip.stateRoot,
    number: "0x1",
    extrinsicsRoot: `0x${"00".repeat(32)}`,
    digest: { logs: [] },
  }
  const replies = new Map<string, unknown>([
    ["chainSpec_v1_genesisHash", node.base.hash],
    ["chain_getFinalizedHead", tip.hash],
    ["chain_getHeader", header],
    ["chain_getBlock", null],
    ["chain_getBlockHash", node.base.hash],
  ])
  const client = createClient((receive) => ({
    send({ id, method }) {
      if (id === undefined) return
      if (!replies.has(method)) throw new Error(method)
      queueMicrotask(() =>
        receive({ jsonrpc: "2.0", id, result: replies.get(method) }),
      )
    },
    disconnect() {},
  }))
  try {
    const signal = AbortSignal.timeout(1000)
    const history = await finalizedBlocks(client, signal)
    expect(await history.hashAt(2, signal)).toBeNull()
    expect(await history.hashAt(1, signal)).toBe(tip.hash)
    expect(await history.hashAt(0, signal)).toBe(node.base.hash)
    expect(await history.block(tip.hash, signal)).toEqual({
      block: { hash: tip.hash, number: 1 },
      parentHash: node.base.hash,
      extrinsics: null,
    })
    replies.set("chain_getBlock", { block: { header, extrinsics: ["0x0400"] } })
    expect((await history.block(tip.hash, signal))?.extrinsics).toEqual([
      "0x0400",
    ])
    replies.set("chain_getBlock", {
      block: { header: { ...header, number: "0x2" }, extrinsics: [] },
    })
    await expect(history.block(tip.hash, signal)).rejects.toThrow(
      "did not match",
    )
    replies.set("chain_getBlock", null)
    replies.set("chain_getHeader", null)
    expect(await history.block(tip.hash, signal)).toBeNull()
  } finally {
    client.destroy()
  }
})
