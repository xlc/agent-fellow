import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AccountId, Blake2256, Storage } from "@polkadot-api/substrate-bindings"
import { getTypedCodecs } from "polkadot-api"
import { assetHub, relay } from "../../.papi/descriptors/dist/index.js"
import { StorageCodecs } from "../../src/chain/codecs.ts"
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

async function balanceFixture(policy: Record<string, string | number>) {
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
  const eventsKey = eventDecoder(metadata).key
  const accountCodec = new StorageCodecs().get(
    { metadata, metadataHash: toHex(Blake2256(metadata)) },
    "System",
    "Account",
  )
  const address = (id: number) => AccountId(0).dec(new Uint8Array(32).fill(id))
  const key = (id: number) => accountCodec.key(address(id))
  const { query } = await getTypedCodecs(relay)
  const encode = (free: bigint, reserved = 0n) =>
    toHex(
      query.System.Account.value.enc({
        nonce: 0,
        providers: 1,
        consumers: 0,
        sufficients: 0,
        data: { free, reserved, frozen: 0n, flags: 0n },
      }),
    )
  await storage.overlay(
    "balances-base",
    [
      [key(1), encode(1000n)],
      [key(2), encode(20n)],
      [key(4), encode(50n)],
    ],
    "common",
  )
  layers.set(node.base.hash, "balances-base")
  async function block(
    tag: number,
    parent: FixtureBlock,
    rows: [Hex, Hex | null][],
  ) {
    const next = node.block(tag, parent)
    next.metadata = node.base.metadata
    await storage.overlay(next.hash, rows, layer(parent.hash))
    layers.set(next.hash, next.hash)
    return next
  }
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
            balanceOutliers: {
              ...policy,
              notificationId: "ops",
            },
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
    await until("balance policy activated", () => {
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
    const hasFacts = (block: FixtureBlock, branch: string) =>
      Boolean(
        monitor
          ?.query("SELECT 1 FROM outlier_blocks WHERE hash=? AND branch=?")
          .get(block.hash, branch),
      )
    return {
      node,
      eventsKey,
      address,
      key,
      encode,
      block,
      config,
      log,
      until,
      hasFacts,
      monitor,
      core,
      async restartAt(selected: FixtureBlock) {
        child.kill("SIGTERM")
        await child.exited
        node.select(selected)
        child = launchCli(config, log)
      },
      async [Symbol.asyncDispose]() {
        await close()
      },
    }
  } catch (cause) {
    const output = await log.text()
    await close()
    throw new Error(output, { cause })
  }
  async function close() {
    child.kill("SIGTERM")
    await child.exited
    core?.close()
    monitor?.close()
    server.stop(true)
    await storage.close()
    await rm(directory, { recursive: true, force: true })
  }
}

test("all changed relay accounts feed balance outliers and fork corrections without event reads", async () => {
  await using fixture = await balanceFixture({
    windowBlocks: 2,
    trainingWindows: 3,
    sizePercentile: "50",
    burstPercentile: "50",
    minimumTail: 1,
    maxTrainingLagBlocks: 2,
  })
  const {
    node,
    eventsKey,
    address,
    key,
    encode,
    block,
    config,
    log,
    until,
    hasFacts,
    monitor,
    core,
    restartAt,
  } = fixture
  try {
    const training: FixtureBlock[] = []
    let next = node.base
    for (let tag = 2; tag <= 7; tag++) {
      next = await block(tag, next, [
        [key(1), encode(1000n - 10n * BigInt(tag - 1))],
      ])
      training.push(next)
    }
    const spike = await block(8, next, [
      [key(1), encode(841n)],
      [key(2), null],
      [key(3), encode(30n)],
      [key(4), encode(30n, 20n)],
    ])
    const end = await block(9, spike, [[key(1), encode(831n)]])
    const alternate = await block(10, next, [[key(1), encode(930n)]])
    const skipped = await block(11, end, [[key(1), encode(731n)]])
    const jump = await block(12, skipped, [[key(1), encode(631n)]])
    const unchanged = await block(13, jump, [])
    for (const selected of training) {
      node.announce(selected)
      node.select(selected)
      await until(`selected training block #${selected.number}`, () =>
        hasFacts(selected, "selected"),
      )
      node.finalize(selected)
      await until(`finalized training block #${selected.number}`, () =>
        hasFacts(selected, "finalized"),
      )
    }
    node.announce(spike)
    node.select(spike)
    await until(
      "three account changes",
      () => deliveredNotifications(core).length === 3,
    )
    const balances = deliveredNotifications(core).map(({ notice }) =>
      "outlier" in notice ? notice.outlier : undefined,
    )
    expect(balances).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "balance-change",
          account: address(1),
          before: "940",
          after: "841",
        }),
        expect.objectContaining({
          kind: "balance-change",
          account: address(2),
          before: "20",
          after: "0",
        }),
        expect.objectContaining({
          kind: "balance-change",
          account: address(3),
          before: "0",
          after: "30",
        }),
      ]),
    )
    node.announce(end)
    node.select(end)
    await until("live burst", () => deliveredNotifications(core).length === 4)
    expect(deliveredNotifications(core).at(-1)?.notice).toMatchObject({
      change: "initial",
      source: { hash: end.hash },
      outlier: {
        kind: "balance-burst",
        count: { cutoff: "2", value: "4" },
        decreases: { cutoff: "20", value: "129" },
        baseline: { start: 1, end: { number: 6, hash: next.hash } },
      },
    })
    const status = await operatorStatus(await loadConfig(config), relayGenesis)
    expect(status.chains[0]?.checkpoint?.outliers).toMatchObject({
      window: {
        start: 7,
        end: 8,
        model: { size: { cutoff: "10" }, burst: { volume: { cutoff: "20" } } },
      },
      counts: [
        { detector: "balance-burst", branch: "selected", count: 1 },
        { detector: "balance-change", branch: "selected", count: 3 },
      ],
    })
    await restartAt(alternate)
    await until(
      "orphan corrections",
      () => deliveredNotifications(core).length === 8,
    )
    node.announce(spike)
    node.announce(end)
    node.select(end)
    await until(
      "reinstatements",
      () => deliveredNotifications(core).length === 12,
    )
    expect(
      deliveredNotifications(core).map(
        ({ notice }) => "change" in notice && notice.change,
      ),
    ).toEqual([
      ...Array(4).fill("initial"),
      ...Array(4).fill("orphaned"),
      ...Array(4).fill("reinstated"),
    ])
    node.announce(skipped)
    node.announce(jump)
    node.select(jump)
    await until(
      "jump committed",
      () =>
        monitor
          ?.query<{ hash: Hex }, []>(
            "SELECT json_extract(best,'$.block.hash') AS hash FROM monitor_checkpoint",
          )
          .get()?.hash === jump.hash,
    )
    expect(
      monitor
        ?.query("SELECT COUNT(*) AS count FROM outlier_blocks WHERE height > ?")
        .get(end.number),
    ).toEqual({ count: 0 })
    node.finalize(jump)
    await until(
      "jump finalized",
      () =>
        monitor
          ?.query<{ hash: Hex }, []>(
            "SELECT json_extract(finalized,'$.hash') AS hash FROM monitor_checkpoint",
          )
          .get()?.hash === jump.hash,
    )
    node.announce(unchanged)
    node.select(unchanged)
    await until("zero-change block", () => hasFacts(unchanged, "selected"))
    expect(
      monitor
        ?.query<{ facts: string }, [Hex]>(
          "SELECT facts FROM outlier_blocks WHERE hash=?",
        )
        .get(unchanged.hash)?.facts,
    ).toBe(JSON.stringify({ amounts: [], count: 0, volume: "0" }))
    const afterGap = await operatorStatus(
      await loadConfig(config),
      relayGenesis,
    )
    expect(afterGap.chains[0]?.checkpoint?.outliers?.window?.model).toEqual({
      reason: "coverage-gap",
    })
    expect(
      node.requests.some(({ params }) =>
        JSON.stringify(params).includes(eventsKey),
      ),
    ).toBe(false)
  } catch (cause) {
    throw new Error(await log.text(), { cause })
  }
}, 20_000)

test("the first covered block detects an inclusive decrease with no training or events", async () => {
  await using f = await balanceFixture({ minimumDecrease: "20" })
  const {
    node,
    block,
    key,
    encode,
    core,
    monitor,
    until,
    hasFacts,
    config,
    address,
  } = f
  // Both siblings start at 1000, 20 and 50. A change in reserves alone has no net cost.
  const common: [Hex, Hex | null][] = [
    [key(3), encode(100n)],
    [key(4), encode(30n, 20n)],
  ]
  const permitted = await block(2, node.base, [
    [key(1), encode(981n)],
    [key(2), encode(1n)],
    ...common,
  ])
  const spike = await block(3, node.base, [
    [key(1), encode(979n)],
    [key(2), null],
    ...common,
  ])
  const status = async () =>
    (await operatorStatus(await loadConfig(config), relayGenesis)).chains[0]
      ?.checkpoint?.outliers
  expect((await status())?.coverage).toBe("waiting for policy activation")
  node.announce(spike)
  node.select(spike)
  const deliveries = () => deliveredNotifications(core)
  await until("two first-block decreases", () => deliveries().length === 2)
  const findings = deliveries().map(
    ({ notice }) => "outlier" in notice && notice.outlier,
  )
  expect(findings).toEqual(
    expect.arrayContaining([
      {
        kind: "balance-decrease",
        account: address(1),
        before: "1000",
        after: "979",
        minimum: "20",
      },
      {
        kind: "balance-decrease",
        account: address(2),
        before: "20",
        after: "0",
        minimum: "20",
      },
    ]),
  )
  expect(await status()).toMatchObject({
    coverage: "sampled",
    minimumDecrease: "20",
    window: null,
  })
  expect(
    monitor?.query("SELECT count(*) AS n FROM outlier_windows").get(),
  ).toEqual({ n: 0 })
  await f.restartAt(permitted)
  await until("orphaned after restart", () => deliveries().length === 4)
  expect(hasFacts(spike, "orphaned")).toBe(true)
  node.announce(spike)
  node.select(spike)
  await until("same occurrences reinstated", () => deliveries().length === 6)
  expect(
    deliveries().map(
      ({ notice }) => "change" in notice && [notice.change, notice.source.hash],
    ),
  ).toEqual(
    (
      [
        "initial",
        "initial",
        "orphaned",
        "orphaned",
        "reinstated",
        "reinstated",
      ] as const
    ).map((change) => [change, spike.hash]),
  )
  const skipped = await block(4, spike, [[key(1), encode(800n)]])
  const jump = await block(5, skipped, [[key(1), encode(600n)]])
  node.announce(skipped)
  node.announce(jump)
  node.select(jump)
  await until(
    "jump committed",
    () =>
      monitor
        ?.query<{ hash: Hex }, []>(
          "SELECT json_extract(best,'$.block.hash') AS hash FROM monitor_checkpoint",
        )
        .get()?.hash === jump.hash,
  )
  expect((await status())?.coverage).toBe("gap")
  const normal = await block(6, jump, [[key(1), encode(581n)]])
  node.announce(normal)
  node.select(normal)
  await until("permitted decrease evaluated", () =>
    hasFacts(normal, "selected"),
  )
  expect(
    monitor
      ?.query("SELECT findings FROM outlier_blocks WHERE hash=?")
      .get(normal.hash),
  ).toEqual({ findings: "[]" })
  expect(deliveries()).toHaveLength(6)
  expect(
    node.requests.some(({ params }) =>
      JSON.stringify(params).includes(f.eventsKey),
    ),
  ).toBe(false)
}, 20000)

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
