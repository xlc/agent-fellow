import { expect, test } from "bun:test"
import { TargetAncestry } from "../../src/monitor/synchronizer.ts"
import { RpcFixture } from "../chain/rpc-fixture.ts"

test("checks a pinned branch against its tip and parent without RPC and reuses historical headers", async () => {
  const f = new RpcFixture()
  const one = f.block(2, f.base)
  const two = f.block(3, one)
  const tip = f.block(4, two)
  const other = f.block(5, one)
  const reads: string[] = []
  const signal = new AbortController()
  const branch = new TargetAncestry(
    tip,
    {
      async headerAt(hash) {
        reads.push(hash)
        const header = f.blocks.get(hash)
        if (!header) throw new Error("Unexpected header")
        return header
      },
    },
    signal.signal,
  )
  expect(await branch.contains(tip)).toBe(true)
  expect(await branch.contains(two)).toBe(true)
  expect(await branch.contains(other)).toBe(false)
  expect(await branch.contains(f.block(6, tip))).toBe(false)
  expect(reads).toEqual([])
  expect(await branch.contains(f.base)).toBe(true)
  expect(await branch.contains(one)).toBe(true)
  expect(reads).toEqual([two.hash, one.hash])
  signal.abort()
  await expect(branch.contains(tip)).rejects.toMatchObject({
    kind: "cancelled",
  })
})
test("ancestry stays unknown if an intermediate header is missing or disconnected", async () => {
  const f = new RpcFixture()
  const one = f.block(2, f.base)
  const two = f.block(3, one)
  for (const wrong of [f.base, { ...one, number: 0 }]) {
    const branch = new TargetAncestry(
      two,
      { headerAt: async () => wrong },
      AbortSignal.timeout(1000),
    )
    await expect(branch.contains(f.base)).rejects.toMatchObject({
      kind: "incomplete",
    })
  }
  const missing = new TargetAncestry(
    two,
    {
      headerAt: async () => {
        throw new Error("Missing historical header")
      },
    },
    AbortSignal.timeout(1000),
  )
  await expect(missing.contains(f.base)).rejects.toThrow(
    "Missing historical header",
  )
})
