import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  Storage,
  Twox64Concat,
  Twox128,
} from "@polkadot-api/substrate-bindings"
import { inspectState } from "../../scripts/inspect-state.ts"
import { bytes, toHex } from "../../src/chain/rpc.ts"
import type { Hex } from "../../src/chain/source.ts"
import { type FixtureBlock, RpcFixture } from "../chain/rpc-fixture.ts"
import {
  launchCli,
  loopback,
  root,
  waitForCli,
} from "../fixtures/service-rpc.ts"

test("a runtime fork replaces the layout, migration observation and raw coverage atomically", async () => {
  const directory = await mkdtemp(join(tmpdir(), "fellow-layout-"))
  const node = new RpcFixture()
  const prefix = (name: string) => bytes(Storage("ActualPrefix")(name).enc())
  const oldPrefix = prefix("Items")
  const newPrefix = prefix("Opaque")
  const item = bytes(oldPrefix + toHex(Twox64Concat(Uint8Array.of(4))).slice(2))
  const opaque = bytes(newPrefix + toHex(Twox128(Uint8Array.of(4))).slice(2))
  const baseline = node.block(2, node.base, { [item]: "0x3412" })
  const upgrade = node.block(3, baseline, { [opaque]: "0x01000200" }, {}, 2)
  const migrating = node.block(
    4,
    upgrade,
    { [opaque]: "0xab", "0xf0": "0x01" },
    {},
    2,
  )
  const sibling = node.block(5, baseline, {
    [item]: "0x0201",
    [opaque]: "0xff",
  })
  node.best = baseline
  node.finalized = baseline
  let refused = 0
  let available = false
  const server = loopback(node, ({ method, params }) => {
    if (
      available ||
      method !== "state_getKeysPaged" ||
      params?.[0] !== newPrefix ||
      params[3] !== upgrade.hash
    )
      return false
    refused++
    return true
  })
  const config = join(directory, "config.ts")
  await Bun.write(
    config,
    "export default " +
      JSON.stringify({
        dataDirectory: directory,
        chains: [
          {
            genesis: node.base.hash,
            label: "Layout",
            rpc: `ws://127.0.0.1:${server.port}`,
            retry: { attempts: 10, initialDelayMs: 100, maxDelayMs: 200 },
            monitor: {
              invariants: [
                {
                  module: join(root, "tests/fixtures/layout-invariant.ts"),
                  checks: [{ id: "layout-fixture" }],
                },
              ],
            },
          },
        ],
      }),
  )
  const log = Bun.file(join(directory, "service.log"))
  const child = launchCli(config, log)
  const until = waitForCli(() => child, log)
  const path = join(directory, "chains", node.base.hash, "state.sqlite")
  let core: Database | undefined
  let state: Database | undefined
  try {
    await until("monitor connection", () => node.connections.size > 0)
    core = new Database(join(directory, "agent.sqlite"), { readonly: true })
    state = new Database(path, { readonly: true })
    state.exec("PRAGMA busy_timeout=2000")
    const result = (block: FixtureBlock) => {
      const row = core
        ?.query<{ payload: string }, [Hex]>(
          "SELECT payload FROM observations WHERE block_hash=? AND json_extract(payload,'$.kind')='result' ORDER BY rowid DESC LIMIT 1",
        )
        .get(block.hash)
      return row && JSON.parse(row.payload)
    }
    async function verify(block: FixtureBlock, entry: "Items" | "Opaque") {
      await until("committed layout result", () => !!result(block))
      const source = block.tries.get(null)
      if (!source) throw new Error("Missing pinned main trie")
      const active = entry === "Items" ? oldPrefix : newPrefix
      const running = source.has("0xf0")
      const rows = [...source]
        .filter(([key]) => key.startsWith(active) || key === "0xf0")
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => ({ key, value }))
      expect(inspectState(path, { prefix: "0x", limit: 10 })).toMatchObject({
        best: { hash: block.hash },
        cached: { rows, truncated: false },
      })
      const persisted = state
        ?.query<{ best: string; state: string }, []>(
          "SELECT best,state FROM monitor_checkpoint CROSS JOIN migration_observations WHERE id='layout-fixture'",
        )
        .get()
      if (!persisted) throw new Error("Missing layout observation")
      expect(JSON.parse(persisted.best).watch).toMatchObject({
        keys: [{ childTrie: null, key: "0xf0" }],
        mainTriePrefixes: [active],
      })
      expect(JSON.parse(persisted.state)).toEqual({
        state: { entry, phase: running ? "running" : "idle" },
      })
      const frame = result(block)
      if (running) {
        expect(frame).toMatchObject({
          branch: null,
          outcome: { kind: "deferred" },
        })
      } else {
        const key = entry === "Items" ? item : opaque
        const encoded = source.get(key)
        if (!encoded) throw new Error("Missing pinned account")
        const raw = Buffer.from(encoded.slice(2), "hex")
        const value = raw.readUIntLE(0, entry === "Items" ? 2 : 4)
        expect(frame).toMatchObject({
          branch: entry,
          outcome: {
            kind: "evaluated",
            status: value > 65535 ? "error" : "ok",
            details: { value: String(value) },
          },
        })
      }
    }
    await verify(baseline, "Items")
    node.announce(upgrade)
    node.select(upgrade)
    await until("failed read of new scope", () => refused > 0)
    await verify(baseline, "Items")
    expect(result(upgrade)).toBeNull()
    available = true
    await verify(upgrade, "Opaque")
    node.announce(migrating)
    node.select(migrating)
    await verify(migrating, "Opaque")
    node.announce(sibling)
    node.select(sibling)
    await verify(sibling, "Items")
    expect(
      core
        .query(
          "SELECT orphaned FROM observations WHERE block_hash=? AND json_extract(payload,'$.kind')='result'",
        )
        .get(upgrade.hash),
    ).toEqual({ orphaned: 1 })
  } finally {
    child.kill("SIGTERM")
    await child.exited
    state?.close()
    core?.close()
    await server.stop(true)
    await rm(directory, { recursive: true, force: true })
  }
}, 15000)
