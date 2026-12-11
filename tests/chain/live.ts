import assert from "node:assert/strict"
import { createClient } from "@polkadot-api/substrate-client"
import { getWsProvider } from "@polkadot-api/ws-provider"
import { childStorageKey } from "../../src/chain/child-storage.ts"
import { openStateSource } from "../../src/chain/client.ts"
import { StorageCodecs } from "../../src/chain/codecs.ts"
import { bytes, hash, toHex } from "../../src/chain/rpc.ts"
import type {
  BlockRef,
  Hex,
  StateSource,
  WatchPlan,
} from "../../src/chain/source.ts"
import { WatchCoverage } from "../../src/monitor/watch-coverage.ts"

const [, , endpoint, expectedGenesis] = process.argv
if (!endpoint || !expectedGenesis) {
  throw new Error(
    "Usage: bun tests/chain/live.ts <private-asset-hub-ws-url> <genesis-hash>",
  )
}

const signal = AbortSignal.timeout(45_000)
const options = {
  endpoint,
  expectedGenesisHash: hash(expectedGenesis),
  trustStorageFeed: true,
}
const reference = createClient(getWsProvider(endpoint))
let source: StateSource | undefined

try {
  source = await openStateSource(options, signal)
  const current = source.getBestHead()
  const runtime = await source.withBlock(current.hash, signal, (block) =>
    block.runtime(),
  )
  const codecs = new StorageCodecs()
  const accounts = codecs.get(runtime, "System", "Account")
  const accountBucket = bytes(`${accounts.prefix()}00`)
  const now = codecs.get(runtime, "Timestamp", "Now").key()
  const watch: WatchPlan = {
    keys: [{ childTrie: null, key: now }],
    mainTriePrefixes: [accountBucket],
  }
  const required = new WatchCoverage(watch)
  const build = await reference.request("system_version", [], signal)
  const shortScope = await compare(source, current, watch, accountBucket, now)
  for (const [key, value] of shortScope.rows) {
    if (!key.startsWith(accountBucket)) continue
    accounts.decodeKey(key)
    assert(value !== null)
    accounts.decode(Buffer.from(value.slice(2), "hex"))
  }

  let checkpoint = current
  let state = shortScope.rows
  let feedBlocks = 0
  const evidence: { path: string; block: Hex; rows: number; ms: number }[] = [
    {
      path: "snapshot",
      block: current.hash,
      rows: state.size,
      ms: shortScope.ms,
    },
  ]
  for await (const event of source.heads(signal)) {
    if (event.kind !== "best" && event.kind !== "head-gap") continue
    const target = event.kind === "head-gap" ? event.best.block : event.block
    if (event.kind === "best" && target.hash === checkpoint.hash) continue
    const simulateGap =
      feedBlocks === 1 && !evidence.some(({ path }) => path === "skipped feed")
    const start = performance.now()
    if (
      event.kind === "best" &&
      !simulateGap &&
      target.parentHash === checkpoint.hash
    ) {
      const writes = await source.writesAt(target.hash, watch, 300, signal)
      if (new WatchCoverage(writes.covered).covers(required)) {
        const changed = writes.changes.some(({ key }) => key === now)
        for (const { key, value } of writes.changes) {
          if (key === now) state.set(key, value ? toHex(value) : null)
          else if (value) state.set(key, toHex(value))
          else state.delete(key)
        }
        const ms = performance.now() - start
        assert.deepEqual(
          state,
          await independent(target.hash, accountBucket, now),
        )
        evidence.push({
          path: changed ? "feed with watched writes" : "feed",
          block: target.hash,
          rows: state.size,
          ms,
        })
        feedBlocks += 1
        checkpoint = target
        if (
          feedBlocks >= 3 &&
          evidence.some(({ path }) => path === "skipped feed")
        )
          break
        continue
      }
    }
    const recovered = await compare(source, target, watch, accountBucket, now)
    state = recovered.rows
    checkpoint = target
    evidence.push({
      path: simulateGap ? "skipped feed" : "reconciliation",
      block: target.hash,
      rows: state.size,
      ms: recovered.ms,
    })
  }
  assert(evidence.some(({ path }) => path === "feed with watched writes"))
  source.close()

  source = await openStateSource(
    { ...options, probeWatch: () => watch },
    signal,
  )
  const reconnected = source.getBestHead()
  const reconnect = await compare(
    source,
    reconnected,
    watch,
    accountBucket,
    now,
  )
  evidence.push({
    path: "reconnect",
    block: reconnected.hash,
    rows: reconnect.rows.size,
    ms: reconnect.ms,
  })
  const child = await checkChild(source, reconnected.hash)

  const pruned = await reference.request(
    "chain_getHeader",
    [options.expectedGenesisHash],
    signal,
  )
  if (pruned === null) {
    await assert.rejects(source.headerAt(options.expectedGenesisHash, signal), {
      kind: "unavailable",
    })
  }
  console.log(
    JSON.stringify(
      {
        genesis: source.genesisHash,
        build,
        runtime: runtime.specVersion,
        accountBucket,
        checkedUnavailableHistory: pruned === null,
        child,
        evidence,
      },
      null,
      2,
    ),
  )
} finally {
  source?.close()
  reference.destroy()
}

async function compare(
  source: StateSource,
  block: BlockRef,
  watch: WatchPlan,
  prefix: Hex,
  exact: Hex,
) {
  const start = performance.now()
  const rows = await source.withBlock(block.hash, signal, async (pinned) => {
    const result = new Map<Hex, Hex | null>()
    let completed = false
    for await (const event of pinned.snapshot(watch)) {
      if (event.kind === "complete") {
        assert.equal(event.blockHash, block.hash)
        completed = true
      } else {
        for (const row of event.rows)
          result.set(row.key, row.value === null ? null : toHex(row.value))
      }
    }
    assert(completed)
    return result
  })
  const ms = performance.now() - start
  assert.deepEqual(rows, await independent(block.hash, prefix, exact))
  return { rows, ms }
}

async function independent(
  block: Hex,
  prefix: Hex,
  exact: Hex,
): Promise<Map<Hex, Hex | null>> {
  const [pairs, raw] = await Promise.all([
    reference.request<[Hex, Hex][]>("state_getPairs", [prefix, block], signal),
    reference.request<Hex | null>("state_getStorage", [exact, block], signal),
  ])
  const rows = new Map<Hex, Hex | null>(pairs)
  rows.set(exact, raw)
  return rows
}

async function checkChild(
  source: StateSource,
  block: Hex,
): Promise<{ trie: Hex; key: Hex; block: Hex } | null> {
  const prefix = childStorageKey("0x")
  const [root] = await reference.request<Hex[]>(
    "state_getKeysPaged",
    [prefix, 1, null, block],
    signal,
  )
  if (!root) return null
  const [key] = await reference.request<Hex[]>(
    "childstate_getKeysPaged",
    [root, null, 1, null, block],
    signal,
  )
  if (!key) return null
  const childTrie = bytes(`0x${root.slice(prefix.length)}`)
  const value = await reference.request<Hex>(
    "childstate_getStorage",
    [root, key, block],
    signal,
  )
  await source.withBlock(block, signal, async (pinned) => {
    const exact: WatchPlan = {
      keys: [{ childTrie, key }],
      mainTriePrefixes: [],
    }
    const range: WatchPlan = {
      keys: [],
      mainTriePrefixes: [],
      childTriePrefixes: [{ childTrie, prefix: key }],
    }
    for (const plan of [exact, range]) {
      let found = false
      let complete = false
      for await (const event of pinned.snapshot(plan)) {
        if (event.kind === "complete") complete = true
        else
          for (const row of event.rows) {
            if (row.key !== key) continue
            assert(row.value)
            assert.equal(row.childTrie, childTrie)
            assert.equal(toHex(row.value), value)
            found = true
          }
      }
      assert(found && complete)
    }
  })
  return { trie: childTrie, key, block }
}
