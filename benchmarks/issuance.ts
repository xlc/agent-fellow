import { strict as assert } from "node:assert"
import type { Hex, StorageChange } from "../src/chain/source.ts"
import { StateStore } from "../src/monitor/state-store.ts"
import { ReactiveSdk } from "../src/reactive/settle.ts"

type Balance = { free: number; reserved: number }
const seed = 1701
const watch = { keys: [], mainTriePrefixes: ["0xaa"] } as const
const coverage = { blockHash: "0x00", covered: watch } as const
const key = (id: number): Hex => `0xaa${id.toString(16).padStart(8, "0")}`
const layout = {
  childTrie: null,
  prefix: "0xaa" as const,
  encode: key,
  decodeKey: (value: Hex) => Number.parseInt(value.slice(4), 16),
  codec: {
    identity: "synthetic free and reserved u32",
    decode(bytes: Uint8Array): Balance {
      const view = new DataView(
        bytes.buffer,
        bytes.byteOffset,
        bytes.byteLength,
      )
      return {
        free: view.getUint32(0, true),
        reserved: view.getUint32(4, true),
      }
    },
  },
}
function row(id: number, balance: Balance | null): StorageChange {
  if (!balance) return { childTrie: null, key: key(id), value: null }
  const value = Buffer.alloc(8)
  value.writeUInt32LE(balance.free, 0)
  value.writeUInt32LE(balance.reserved, 4)
  return { childTrie: null, key: key(id), value }
}

function run(accounts: number) {
  const reference = new Map<number, Balance>()
  let random = seed
  const next = () => {
    random = (Math.imul(1664525, random) + 1013904223) >>> 0
    return random
  }
  const initial: StorageChange[] = []
  for (let id = 0; id < accounts; id++) {
    const balance = { free: next() % 1000000, reserved: next() % 10000 }
    reference.set(id, balance)
    initial.push(row(id, balance))
  }
  const sdk = new ReactiveSdk(new StateStore())
  let factor = 1n
  const shared = sdk.input("configuration", "shared factor", factor)
  let branch: ReturnType<ReactiveSdk["branch"]> | undefined
  function build() {
    branch?.dispose()
    branch = sdk.branch(watch)
    const total = branch.storage
      .map(layout)
      .sum("synthetic issuance", (balance, id) => {
        const sum = BigInt(balance.free) + BigInt(balance.reserved)
        return id % 8 === 0 ? sum * shared.get() : sum
      })
    sdk.observeResult(
      branch.scope,
      "sum",
      branch.computed("issuance", () => ({
        kind: "evaluated",
        status: "ok",
        message: String(total.get()),
      })),
    )
  }
  function measure(
    phase: string,
    changes: StorageChange[],
    projections: number,
    rebuild = false,
  ) {
    const before = sdk.counters
    const begin = performance.now()
    const outcome = sdk.settle(
      coverage,
      () => {
        sdk.raw.applyTransition(changes)
        shared.set(factor)
      },
      rebuild ? build : undefined,
    )
    const ms = performance.now() - begin
    if (outcome.kind === "shared-failure") throw outcome.error
    let expected = 0n
    for (const [id, balance] of reference) {
      expected +=
        BigInt(balance.free + balance.reserved) * (id % 8 === 0 ? factor : 1n)
    }
    assert.deepEqual(outcome.outcomes.get("sum"), {
      kind: "evaluated",
      status: "ok",
      message: String(expected),
    })
    const after = sdk.counters
    assert.equal(after.projections - before.projections, projections, phase)
    console.log(
      JSON.stringify({
        phase,
        accounts,
        live: reference.size,
        seed,
        rows: changes.length,
        ms,
        projections,
        decodes: after.decodes - before.decodes,
        indexedMembershipEdits:
          after.rawMembershipEdits - before.rawMembershipEdits,
        rssBytes: process.memoryUsage.rss(),
      }),
    )
  }
  try {
    measure("cold", initial, accounts, true)
    initial.length = 0
    const updated: StorageChange[] = []
    const k = Math.min(16, accounts)
    for (let i = 0; i < k; i++) {
      const id = Math.floor((i * accounts) / k)
      const balance = reference.get(id)
      assert(balance)
      balance.free++
      updated.push(row(id, balance))
    }
    measure("independent", updated, k)
    measure(
      "unrelated",
      [{ childTrie: null, key: "0xbb", value: Uint8Array.of(1) }],
      0,
    )
    factor = 2n
    measure("shared", [], Math.ceil(accounts / 8))
    const deleted: StorageChange[] = []
    for (let id = 0; id < k; id++) {
      reference.delete(id)
      deleted.push(row(id, null))
    }
    measure("delete", deleted, 0)
    const added: StorageChange[] = []
    for (let id = 0; id < k; id++) {
      const balance = { free: next() % 1000000, reserved: next() % 10000 }
      reference.set(id, balance)
      added.push(row(id, balance))
    }
    measure("reinsert", added, k)
    measure("branch-rebuild", [], reference.size, true)
  } finally {
    sdk.dispose()
  }
}

const sizes = process.argv.slice(2).map(Number)
for (const size of sizes.length ? sizes : [1000, 10000]) {
  assert(
    Number.isSafeInteger(size) && size > 0 && size <= 0xffffffff,
    "Use positive account counts up to 2^32-1",
  )
  run(size)
}
