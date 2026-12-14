import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AccountId, Storage } from "@polkadot-api/substrate-bindings"
import { getTypedCodecs } from "polkadot-api"
import { assetHub, relay } from "../../.papi/descriptors/dist/index.js"
import { eventDecoder } from "../../src/chain/events.ts"
import {
  assetHubGenesis,
  relayGenesis,
} from "../../src/chain/polkadot-genesis.ts"
import { bytes, fromHex, toHex } from "../../src/chain/rpc.ts"
import type { Hex } from "../../src/chain/source.ts"
import { loadConfig } from "../../src/config.ts"
import type { ObservationEvent } from "../../src/core/observations.ts"
import { encodeFrame, PROTOCOL_VERSION } from "../../src/core/protocol.ts"
import { operatorStatus } from "../../src/operator/status.ts"
import { chopsticksStorage } from "../chain/chopsticks-fork.ts"
import { type FixtureBlock, RpcFixture } from "../chain/rpc-fixture.ts"
import {
  deliveredNotifications,
  launchCli,
  loopback,
  root,
  scriptRoute,
  waitForCli,
} from "../fixtures/service-rpc.ts"

function transferVector(amounts: [bigint] | [bigint, bigint]): Hex {
  const records = amounts.map((amount) => {
    const balance = Buffer.alloc(16)
    balance.writeBigUInt64LE(amount)
    // ApplyExtrinsic(2), Asset Hub Balances.Transfer, AccountId32 pair, u128, no topics.
    return `00020000000a02${"01".repeat(32)}${"02".repeat(32)}${balance.toString("hex")}00`
  })
  return `0x${(amounts.length * 4).toString(16).padStart(2, "0")}${records.join("")}`
}

test("the service delivers transfer notices and recovers skipped events after a paired restore", async () => {
  const storage = chopsticksStorage()
  const layers = new Map<Hex, string>()
  function layer(block: Hex, trie: Hex | null) {
    const branch = layers.get(block)
    if (trie !== null || branch === undefined)
      throw new Error("Unexpected transfer storage scope")
    return branch
  }
  const node = new RpcFixture({
    values: (block, trie, keys) => storage.values(layer(block, trie), keys),
    page: (block, trie, prefix, cursor, size) =>
      storage.page(layer(block, trie), prefix, cursor, size),
  })
  node.genesisHash = assetHubGenesis
  layers.set(node.base.hash, "common")
  const metadata = await Bun.file(
    join(root, ".papi/metadata/asset-hub.scale"),
  ).bytes()
  node.base.metadata = toHex(metadata)
  const { key } = eventDecoder(metadata)
  const minimum = 10_000_000_000n
  async function block(tag: number, parent: FixtureBlock, rows: Hex) {
    const next = node.block(tag, parent)
    next.metadata = node.base.metadata
    await storage.overlay(next.hash, [[key, rows]], layer(parent.hash, null))
    layers.set(next.hash, next.hash)
    return next
  }
  const left = await block(
    2,
    node.base,
    transferVector([minimum - 1n, minimum]),
  )
  const right = await block(3, node.base, "0x00")
  const skipped = await block(4, left, transferVector([minimum + 1n]))
  const tip = await block(5, skipped, "0x00")
  const server = loopback(node)
  const directory = await mkdtemp(join(tmpdir(), "fellow-transfer-service-"))
  const original = join(directory, "original")
  const restored = join(directory, "restored")
  const config = join(directory, "config.ts")
  const notifier = join(directory, "notify.ts")
  const log = Bun.file(join(directory, "service.log"))
  await writeFile(
    notifier,
    `console.log(JSON.stringify({status:"delivered",receipt:{messageId:Bun.argv[4]}}))`,
  )
  async function configure(dataDirectory: string) {
    await writeFile(
      config,
      `export default ${JSON.stringify({
        dataDirectory,
        ...scriptRoute(notifier, "fixture-room"),
        chains: [
          {
            genesis: assetHubGenesis,
            label: "Asset Hub",
            rpc: `ws://127.0.0.1:${server.port}`,
            monitor: {
              largeTransfers: { minimumDot: "1", notificationId: "ops" },
              invariants: [
                {
                  module: join(root, "tests/fixtures/accounting-invariant.ts"),
                  checks: [{ id: "fixture-accounting" }],
                },
              ],
            },
          },
        ],
      })}`,
    )
  }
  await configure(original)
  let child = launchCli(config, log)
  let db: Database | undefined
  const until = waitForCli(() => child, log)
  function ready(dataDirectory: string) {
    const path = join(dataDirectory, "agent.sqlite")
    if (!db && node.connections.size === 1)
      db = new Database(path, { readonly: true })
    return Boolean(db?.query("SELECT 1 FROM monitor_finality LIMIT 1").get())
  }
  function events(): ObservationEvent[] {
    return (
      db
        ?.query<{ payload: string }, []>(
          "SELECT payload FROM observations WHERE json_extract(payload,'$.kind')='event' ORDER BY sequence",
        )
        .all()
        .map(({ payload }) => JSON.parse(payload)) ?? []
    )
  }
  const actionKinds = () =>
    db?.query("SELECT kind FROM actions ORDER BY rowid").all()
  try {
    await until("transfer monitor ready", () => ready(original))
    node.announce(left)
    node.select(left)
    await until(
      "one provisional transfer notice",
      () => deliveredNotifications(db).length === 1,
    )
    const [first] = events()
    if (!first) throw new Error("Missing transfer receipt")
    expect(first).toMatchObject({
      source: { hash: left.hash },
      transfer: { index: 1, amount: minimum.toString() },
      branch: "selected",
    })
    const [receipt] = deliveredNotifications(db)
    expect(receipt?.notice).toMatchObject({
      kind: "event",
      change: "initial",
      source: { hash: left.hash },
    })

    child.kill("SIGTERM")
    await child.exited
    db?.close()
    db = undefined
    await cp(original, restored, { recursive: true })
    // Simulate a crash before the monitor durably deleted its acknowledged frame.
    {
      using monitor = new Database(
        join(restored, "chains", assetHubGenesis, "state.sqlite"),
      )
      monitor.run(
        "INSERT OR IGNORE INTO result_outbox(id,sequence,ordinal,frame) VALUES (?,?,?,?)",
        [
          first.id,
          first.sequence,
          Number(first.id.split(":").at(-1)),
          encodeFrame({ ...first, version: PROTOCOL_VERSION }),
        ],
      )
    }
    node.select(right)
    await configure(restored)
    child = launchCli(config, log)
    await until("restored core ready", () => ready(restored))
    await until(
      "offline orphan correction",
      () => deliveredNotifications(db).length === 2,
    )
    expect(events().filter(({ id }) => id === first.id)).toHaveLength(1)
    expect(deliveredNotifications(db)[1]?.notice).toMatchObject({
      kind: "event",
      change: "orphaned",
      originalDeliveryId: receipt?.deliveryId,
    })

    node.announce(left)
    node.select(left)
    await until(
      "transfer reinstatement",
      () => deliveredNotifications(db).length === 3,
    )
    expect(deliveredNotifications(db)[2]?.notice).toMatchObject({
      kind: "event",
      change: "reinstated",
    })
    node.announce(skipped)
    node.announce(tip)
    node.select(tip)
    await until("skipped transfer recovered", () =>
      events().some((event) => event.source.hash === skipped.hash),
    )
    const [raw] = await storage.values(layer(skipped.hash, null), [key])
    if (!raw) throw new Error("Missing independent Chopsticks events")
    const codecs = await getTypedCodecs(assetHub)
    const expected = codecs.query.System.Events.value
      .dec(fromHex(raw))
      .flatMap(({ event }, index) => {
        if (event.type !== "Balances" || event.value.type !== "Transfer")
          return []
        const { amount, from, to } = event.value.value
        return [{ index, amount: amount.toString(), from, to }]
      })
    expect(
      events().find((event) => event.source.hash === skipped.hash),
    ).toMatchObject({
      block: { hash: tip.hash },
      live: false,
      transfer: expected[0],
    })
    node.finalize(tip, [right])
    await until("finalized transfer evidence", () =>
      events().some(
        (event) =>
          event.source.hash === skipped.hash && event.branch === "finalized",
      ),
    )
    expect(deliveredNotifications(db)).toHaveLength(3)
    expect(actionKinds()).toEqual([
      { kind: "notify" },
      { kind: "correction" },
      { kind: "correction" },
    ])
  } finally {
    child.kill("SIGTERM")
    await child.exited
    db?.close()
    server.stop(true)
    await storage.close()
    await rm(directory, { recursive: true, force: true })
  }
}, 18_000)

async function relayTransferEncoder() {
  const codecs = await getTypedCodecs(relay)
  const from = AccountId(0).dec(new Uint8Array(32).fill(1))
  const to = AccountId(0).dec(new Uint8Array(32).fill(2))
  return (amount: bigint) =>
    toHex(
      codecs.query.System.Events.value.enc([
        {
          phase: { type: "ApplyExtrinsic", value: 2 },
          event: {
            type: "Balances",
            value: { type: "Transfer", value: { from, to, amount } },
          },
          topics: [],
        },
      ]),
    )
}

test("relay statistical bursts send once after a skipped scan and follow closing-block forks", async () => {
  const storage = chopsticksStorage()
  const layers = new Map<Hex, string>()
  const layer = (block: Hex) => {
    const name = layers.get(block)
    if (!name) throw new Error("Missing statistical fixture layer")
    return name
  }
  const node = new RpcFixture({
    values: (block, _trie, keys) => storage.values(layer(block), keys),
    page: (block, _trie, prefix, cursor, size) =>
      storage.page(layer(block), prefix, cursor, size),
  })
  node.genesisHash = relayGenesis
  layers.set(node.base.hash, "common")
  const metadata = await Bun.file(
    join(root, ".papi/metadata/relay.scale"),
  ).bytes()
  node.base.metadata = toHex(metadata)
  const { key } = eventDecoder(metadata)
  const encodeTransfer = await relayTransferEncoder()
  async function block(tag: number, parent: FixtureBlock, amount: bigint) {
    const next = node.block(tag, parent)
    next.metadata = node.base.metadata
    await storage.overlay(
      next.hash,
      [[key, encodeTransfer(amount)]],
      layer(parent.hash),
    )
    layers.set(next.hash, next.hash)
    return next
  }
  const training: FixtureBlock[] = []
  let next = node.base
  for (let tag = 2; tag <= 7; tag++) {
    next = await block(tag, next, 10n)
    training.push(next)
  }
  const spike = await block(8, next, 99n)
  const end = await block(9, spike, 10n)
  const alternative = await block(10, next, 10n)
  const replacement = await block(11, alternative, 10n)
  const server = loopback(node)
  const directory = await mkdtemp(join(tmpdir(), "fellow-outlier-service-"))
  const config = join(directory, "config.ts")
  const notifier = join(directory, "notify.ts")
  const log = Bun.file(join(directory, "service.log"))
  await writeFile(
    notifier,
    'console.log(JSON.stringify({status:"delivered",receipt:{messageId:Bun.argv[4]}}))',
  )
  await writeFile(
    config,
    `export default ${JSON.stringify({
      dataDirectory: directory,
      ...scriptRoute(notifier, "fixture-room"),
      chains: [
        {
          genesis: relayGenesis,
          label: "Relay",
          rpc: `ws://127.0.0.1:${server.port}`,
          monitor: {
            transferOutliers: {
              windowBlocks: 2,
              trainingWindows: 3,
              sizePercentile: "50",
              burstPercentile: "50",
              minimumTail: 1,
              maxTrainingLagBlocks: 2,
              notificationId: "ops",
            },
            invariants: [
              {
                module: join(root, "tests/fixtures/accounting-invariant.ts"),
                checks: [{ id: "fixture-accounting" }],
              },
            ],
          },
        },
      ],
    })}`,
  )
  let child = launchCli(config, log)
  const until = waitForCli(() => child, log)
  let monitor: Database | undefined
  let core: Database | undefined
  try {
    await until("statistical policy activated", () => {
      try {
        monitor ??= new Database(
          join(directory, "chains", relayGenesis, "state.sqlite"),
          { readonly: true },
        )
        return Boolean(monitor.query("SELECT 1 FROM outlier_policies").get())
      } catch {
        return false
      }
    })
    core = new Database(join(directory, "agent.sqlite"), { readonly: true })
    for (const selected of training) {
      node.announce(selected)
      node.select(selected)
      node.finalize(selected)
      await until(`training block #${selected.number}`, () =>
        Boolean(
          monitor
            ?.query(
              "SELECT 1 FROM outlier_blocks WHERE hash=? AND branch='finalized'",
            )
            .get(selected.hash),
        ),
      )
    }
    node.announce(spike)
    node.announce(end)
    node.select(end)
    await until("live burst", () => deliveredNotifications(core).length === 1)
    const [initial] = deliveredNotifications(core)
    expect(initial?.notice).toMatchObject({
      change: "initial",
      source: { hash: end.hash },
      outlier: {
        kind: "transfer-burst",
        count: { cutoff: "2", value: "2" },
        volume: { cutoff: "20", value: "109" },
        baseline: { start: 1, end: { number: 6, hash: next.hash } },
      },
    })
    const recovered = core
      .query<{ live: number }, [Hex]>(
        "SELECT json_extract(payload,'$.live') AS live FROM observations WHERE json_extract(payload,'$.source.hash')=? AND json_extract(payload,'$.outlier.kind')='transfer-size'",
      )
      .get(spike.hash)
    expect(recovered).toEqual({ live: 0 })
    const status = await operatorStatus(await loadConfig(config), relayGenesis)
    expect(status.chains[0]?.checkpoint?.outliers).toMatchObject({
      window: {
        start: 7,
        end: 8,
        model: { size: { cutoff: "10" }, burst: { volume: { cutoff: "20" } } },
      },
      counts: [
        { detector: "transfer-burst", branch: "selected", count: 1 },
        { detector: "transfer-size", branch: "selected", count: 1 },
      ],
    })
    child.kill("SIGTERM")
    await child.exited
    node.select(replacement)
    child = launchCli(config, log)
    await until(
      "orphan correction",
      () => deliveredNotifications(core).length === 2,
    )
    node.announce(spike)
    node.announce(end)
    node.select(end)
    await until(
      "reinstatement",
      () => deliveredNotifications(core).length === 3,
    )
    expect(
      deliveredNotifications(core).map(
        ({ notice }) => "change" in notice && notice.change,
      ),
    ).toEqual(["initial", "orphaned", "reinstated"])
  } finally {
    child.kill("SIGTERM")
    await child.exited
    core?.close()
    monitor?.close()
    server.stop(true)
    await storage.close()
    await rm(directory, { recursive: true, force: true })
  }
}, 20_000)

test("collects finalized transfers even when timestamp storage cannot be reported", async () => {
  const node = new RpcFixture()
  node.genesisHash = relayGenesis
  const metadata = await Bun.file(
    join(root, ".papi/metadata/relay.scale"),
  ).bytes()
  const { key } = eventDecoder(metadata)
  node.base.metadata = toHex(metadata)
  const timestamp = bytes(Storage("Timestamp")("Now").enc())
  const encodeTransfer = await relayTransferEncoder()
  const block = node.block(2, node.base, {
    [key]: encodeTransfer(42n),
    [timestamp]: "0xffffffffffffffff",
  })
  block.metadata = node.base.metadata
  node.select(block)
  node.finalize(block)
  const server = loopback(node)
  try {
    const child = Bun.spawn(
      [
        process.execPath,
        join(root, "scripts/collect-transfer-history.ts"),
        `ws://127.0.0.1:${server.port}`,
        relayGenesis,
        "1",
        "1",
      ],
      { stdout: "pipe", stderr: "pipe" },
    )
    const [output, error, status] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    if (status !== 0) throw new Error(`Collector exited ${status}: ${error}`)
    expect(JSON.parse(output)).toMatchObject({
      genesis: relayGenesis,
      number: 1,
      hash: block.hash,
      timestamp: null,
      transfers: [{ amount: "42" }],
    })
  } finally {
    server.stop(true)
  }
})
