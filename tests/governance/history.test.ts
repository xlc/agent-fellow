import { expect, test } from "bun:test"
import { toHex } from "../../src/chain/rpc.ts"
import {
  extrinsicEvents,
  finalizedBlocks,
} from "../../src/governance/history.ts"
import { RpcFixture } from "../chain/rpc-fixture.ts"
import { rpcFixture } from "./fixtures.ts"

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
  using rpc = rpcFixture((method) => {
    if (!replies.has(method)) throw new Error(method)
    return replies.get(method)
  })
  const signal = AbortSignal.timeout(1000)
  const history = await finalizedBlocks(rpc.client, signal)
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
  await expect(
    history.block(tip.hash, signal),
  ).rejects.toThrowErrorMatchingSnapshot()
  replies.set("chain_getBlock", null)
  replies.set("chain_getHeader", null)
  expect(await history.block(tip.hash, signal)).toBeNull()
})

test("padded module errors preserve the following proxy outcome and still reject trailing bytes", async () => {
  // Two adjacent records from extrinsic 2 of finalized Collectives block 10,254,153.
  let raw = "0x080002000000280002000000033c060000000000020000002a000000"
  const metadata = toHex(
    await Bun.file(
      new URL(
        "../fixtures/runtime/collectives-dispatch-events.scale",
        import.meta.url,
      ),
    ).bytes(),
  )
  const node = new RpcFixture()
  const { hash, parentHash } = node.block(2, node.base)
  using rpc = rpcFixture((method, params) => {
    if (method === "state_getMetadata") {
      expect(params).toEqual([parentHash])
      return metadata
    }
    expect(method).toBe("state_getStorage")
    expect(params[1]).toBe(hash)
    return raw
  })
  const body = { block: { number: 1, hash }, parentHash, extrinsics: null }
  const read = () =>
    extrinsicEvents(rpc.client, body, 2, AbortSignal.timeout(1000))
  expect((await read()).events).toMatchSnapshot(
    "batch interruption and proxy result",
  )
  raw += "00"
  await expect(read()).rejects.toThrowErrorMatchingSnapshot()
})
