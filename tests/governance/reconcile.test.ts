import { expect, test } from "bun:test"
import { Blake2256 } from "@polkadot-api/substrate-bindings"
import { fromHex, toHex } from "../../src/chain/rpc.ts"
import type { Hex } from "../../src/chain/source.ts"
import {
  type FinalizedHistory,
  reconcileSubmission,
  type SubmissionEvidence,
} from "../../src/governance/reconcile.ts"

const hash = (number: number): Hex =>
  `0x${number.toString(16).padStart(64, "0")}`
const block = (number: number) => ({ number, hash: hash(number) })
const extrinsic = "0x080102"
const attempt: SubmissionEvidence = {
  genesis: hash(0),
  delegate: "delegate",
  proxyFor: "member",
  nonce: 1,
  extrinsicHash: toHex(Blake2256(fromHex(extrinsic))),
  runtime: hash(123),
  birth: 10,
  death: 15,
  finalizedBeforeBroadcast: block(10),
  operation: {
    kind: "submit",
    callHash: hash(17),
    length: 7,
    track: 9,
    origin: "0xab",
    enactment: { kind: "after", blocks: 5 },
  },
}
const receipt = {
  outer: "ok",
  proxy: "ok",
  operation: attempt.operation,
  referendum: 0,
} as const
function history(
  tip: number,
  inclusion: number | null = null,
  overrides: Partial<FinalizedHistory> = {},
): FinalizedHistory {
  return {
    genesis: attempt.genesis,
    tip: block(tip),
    hashAt: async (n) => hash(n),
    block: async (h) => {
      const n = Number(BigInt(h))
      return {
        block: block(n),
        parentHash: hash(n - 1),
        extrinsics: n === inclusion ? ["0xaa", extrinsic] : ["0xaa"],
      }
    },
    receipt: async (body, index) => {
      expect([body.block.hash, index]).toEqual([hash(inclusion ?? 0), 1])
      return receipt
    },
    ...overrides,
  }
}
const run = (h: FinalizedHistory) =>
  reconcileSubmission(attempt, h, AbortSignal.timeout(2000))
test("requires finalized inclusion with exact bytes, outer and proxy success, plus operation evidence", async () => {
  expect(await run(history(13, 12))).toEqual({
    status: "confirmed",
    block: block(12),
    index: 1,
    referendum: 0,
  })
  for (const [outer, proxy, dispatch] of [
    ["failed", "ok", "outer"],
    ["ok", "failed", "proxy"],
  ] as const) {
    expect(
      await run(
        history(13, 12, {
          receipt: async () => ({ ...receipt, outer, proxy }),
        }),
      ),
    ).toMatchObject({ status: "failed", dispatch })
  }
  for (const evidence of [
    null,
    { ...receipt, proxy: null },
    { ...receipt, referendum: null },
    { ...receipt, operation: { ...attempt.operation, track: 33 } },
  ]) {
    expect(
      await run(history(13, 12, { receipt: async () => evidence })),
    ).toEqual({ status: "unresolved", reason: "events" })
  }
})
test("only complete history through the last mortal height proves expiry", async () => {
  expect(await run(history(13))).toEqual({ status: "pending" })
  expect(await run(history(14))).toEqual({ status: "expired" })
  expect(await run(history(25, 14))).toMatchObject({
    status: "confirmed",
    block: block(14),
  })
  const missing = history(18)
  const read = missing.block
  missing.block = async (h, s) =>
    h === hash(12)
      ? { block: block(12), parentHash: hash(11), extrinsics: null }
      : read(h, s)
  expect(await run(missing)).toEqual({
    status: "unresolved",
    reason: "history",
  })
  expect(await run(history(16, null, { hashAt: async () => null }))).toEqual({
    status: "unresolved",
    reason: "history",
  })
  expect(
    await run(history(16, null, { hashAt: async () => hash(100) })),
  ).toEqual({ status: "unresolved", reason: "conflict" })
  expect(await run(history(16, null, { genesis: hash(1) }))).toEqual({
    status: "unresolved",
    reason: "chain",
  })
  expect(await run(history(9))).toEqual({ status: "pending" })
  expect(
    await reconcileSubmission(
      { ...attempt, birth: 13 },
      history(12, null, {
        block: async () => {
          throw new Error("Before birth")
        },
      }),
      AbortSignal.timeout(2000),
    ),
  ).toEqual({ status: "pending" })
})
