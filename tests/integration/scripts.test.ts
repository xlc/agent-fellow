import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { validateConfig } from "../../src/config.ts"
import type { DurableFrame } from "../../src/core/protocol.ts"
import { startService } from "../../src/core/service.ts"
import { RpcFixture } from "../chain/rpc-fixture.ts"
import {
  deliveredNotifications,
  launchCli,
  loopback,
  waitForCli,
} from "../fixtures/service-rpc.ts"

test("the core schedules one pinned executable per interval and corrects a fork during its run", async () => {
  const node = new RpcFixture()
  node.unsupportedMethod = "state_subscribeStorage"
  const left = node.block(2, node.base)
  const right = node.block(3, node.base)
  node.select(left)
  const server = loopback(node)
  const directory = await mkdtemp(join(tmpdir(), "fellow-scheduled-"))
  const entry = join(directory, "check.ts")
  await writeFile(
    entry,
    `import {open,unlink} from "node:fs/promises"
    const {block} = await Bun.stdin.json()
    const lock = await open("lock","wx")
    try {
      await Bun.write("started",block.hash)
      while (!(await Bun.file("release").exists())) await Bun.sleep(5)
      console.log(JSON.stringify({status:block.hash === process.argv.at(-1) ? "error" : "ok",message:block.hash}))
    } finally {
      await lock.close()
      await unlink("lock")
    }`,
  )
  const config = validateConfig(
    {
      dataDirectory: directory,
      chains: [
        {
          genesis: node.base.hash,
          rpc: `ws://127.0.0.1:${server.port}`,
          label: "Fixture",
          checks: [
            {
              id: "external",
              revision: "rev-2",
              intervalMs: 15,
              command: {
                runtime: "bun",
                entry,
                args: [left.hash],
                cwd: directory,
              },
            },
          ],
        },
      ],
    },
    directory,
  )
  const stop = new AbortController()
  const cleanups: (() => void | Promise<void>)[] = []
  const service = startService({
    config,
    signal: stop.signal,
    onClose: (close) => cleanups.push(close),
  })
  async function until(check: () => boolean | Promise<boolean>) {
    const deadline = performance.now() + 4000
    while (!(await check())) {
      if (performance.now() >= deadline)
        throw new Error("Timed out waiting for executable check")
      await Bun.sleep(5)
    }
  }
  let db: Database | undefined
  try {
    await until(() => Bun.file(join(directory, "started")).exists())
    await Bun.sleep(65)
    db = new Database(join(directory, "agent.sqlite"), { readonly: true })
    const results = () =>
      db
        ?.query<
          { payload: string; orphaned: number; script_state: string },
          []
        >(
          "SELECT payload,orphaned,script_state FROM observations ORDER BY sequence",
        )
        .all()
        .map((row) => ({
          ...row,
          frame: JSON.parse(row.payload) as DurableFrame,
        })) ?? []
    expect(results()).toHaveLength(0)
    node.announce(right)
    node.select(right)
    await Bun.write(join(directory, "release"), "")
    await until(() =>
      results().some(
        (row) =>
          row.frame.kind === "result" &&
          row.frame.block.hash === right.hash &&
          row.script_state === "provisional",
      ),
    )
    expect(results().slice(0, 3)).toMatchObject([
      {
        orphaned: 1,
        script_state: "settled",
        frame: {
          kind: "result",
          revision: "rev-2",
          block: { hash: left.hash },
          outcome: { status: "error", message: left.hash },
        },
      },
      { frame: { kind: "correction", block: { hash: right.hash } } },
      {
        frame: {
          kind: "result",
          block: { hash: right.hash },
          outcome: { status: "ok", message: right.hash },
        },
      },
    ])
    expect(node.connections.size).toBe(1)
    expect(
      node.requests.filter(
        ({ method }) =>
          method.startsWith("state_") ||
          method.startsWith("childstate_") ||
          method === "chainHead_v1_storage",
      ),
    ).toEqual([])
  } finally {
    stop.abort()
    await service
    for (const close of cleanups.reverse()) await close()
    db?.close()
    await server.stop(true)
    await rm(directory, { recursive: true, force: true })
  }
}, 10000)

test("a second chain delivers through an outage while the CLI recovers an offline fork on the original route", async () => {
  const node = new RpcFixture()
  const left = node.block(2, node.base)
  const sibling = node.block(3, node.base)
  const right = node.block(4, sibling)
  const other = new RpcFixture(undefined, 8)
  const violation = other.block(9, other.base)
  node.select(left)
  let historyUnavailable = true
  let disconnected = false
  const server = loopback(node, (req) => {
    if (req.method !== "chain_getHeader" || req.params?.[0] !== sibling.hash)
      return false
    if (historyUnavailable) disconnected = true
    return historyUnavailable
  })
  const otherServer = loopback(other)
  const directory = await mkdtemp(join(tmpdir(), "fellow-offline-script-"))
  const configPath = join(directory, "config.ts")
  const entry = join(directory, "check.ts")
  const notifier = join(directory, "notify.ts")
  const log = Bun.file(join(directory, "core.log"))
  const dbPath = join(directory, "agent.sqlite")
  await writeFile(
    entry,
    `const {block} = await Bun.stdin.json()
    console.log(JSON.stringify({status:block.hash === process.argv.at(-1) ? "error":"ok",message:block.hash}))`,
  )
  await writeFile(
    notifier,
    `const deliveryId = Bun.argv[4]
    console.log(JSON.stringify({status:"delivered",receipt:{messageId:deliveryId}}))`,
  )
  const sources = [
    { genesis: node.base.hash, port: server.port, trigger: left.hash },
    {
      genesis: other.base.hash,
      port: otherServer.port,
      trigger: violation.hash,
    },
  ]
  const configure = (destination: string) =>
    writeFile(
      configPath,
      `export default ${JSON.stringify({
        dataDirectory: directory,
        chains: sources.map((source) => ({
          genesis: source.genesis,
          label: "Fixture",
          rpc: `ws://127.0.0.1:${source.port}`,
          retry: { attempts: 8, initialDelayMs: 100, maxDelayMs: 400 },
          checks: [
            {
              id: "external",
              intervalMs: 60000,
              command: { runtime: "bun", entry, args: [source.trigger] },
            },
          ],
        })),
        chatProviders: [
          {
            id: "ops",
            kind: "script",
            command: { runtime: "bun", entry: notifier },
          },
        ],
        notifications: [{ id: "ops", providerId: "ops", destination }],
        rules: sources.map((source) => ({
          id: source.genesis,
          sourceGenesis: source.genesis,
          checkId: "external",
          status: "error",
          actions: [{ kind: "notify", notificationId: "ops" }],
        })),
      })}`,
    )
  await configure("original")
  let child = launchCli(configPath, log)
  let db: Database | undefined
  const until = waitForCli(() => child, log)
  try {
    await until("script RPC connection", () => node.connections.size === 1)
    db = new Database(dbPath, { readonly: true })
    db.exec("PRAGMA busy_timeout = 2000")
    await until("script alert", () => deliveredNotifications(db).length === 1)
    const [alert] = deliveredNotifications(db)
    if (!alert) throw new Error("Missing original alert")
    expect(alert).toMatchObject({
      destination: "original",
      notice: { kind: "alert", block: { hash: left.hash } },
    })
    child.kill("SIGTERM")
    expect(await child.exited).toBe(0)
    node.select(right)
    other.select(violation)
    await configure("new")
    child = launchCli(configPath, log)
    await until(
      "source loss during historical classification",
      () => disconnected,
    )
    await until("independent chain alert", () =>
      deliveredNotifications(db).some((r) => r.genesis === other.base.hash),
    )
    expect(
      db
        .query("SELECT script_state FROM observations WHERE id=?")
        .get(alert.notice.resultId),
    ).toEqual({ script_state: "recheck" })
    expect(
      deliveredNotifications(db).filter((r) => r.genesis === node.base.hash),
    ).toEqual([alert])
    historyUnavailable = false
    await until("script fork correction", () =>
      deliveredNotifications(db).some((r) => r.notice.kind === "correction"),
    )
    await until(
      "replacement script result",
      () =>
        !!db
          ?.query(
            "SELECT 1 FROM observations WHERE block_hash=? AND script_state='provisional'",
          )
          .get(right.hash),
    )
    expect(
      deliveredNotifications(db).find((r) => r.notice.kind === "correction"),
    ).toMatchObject({
      destination: "original",
      notice: {
        kind: "correction",
        block: { hash: left.hash },
        replacement: { hash: right.hash },
        originalDeliveryId: alert.deliveryId,
        originalReceipt: { messageId: alert.deliveryId },
      },
    })
    expect(
      db
        .query(
          "SELECT kind, destination, status FROM actions WHERE genesis=? ORDER BY rowid",
        )
        .all(node.base.hash),
    ).toEqual([
      { kind: "notify", destination: "original", status: "done" },
      { kind: "correction", destination: "original", status: "done" },
    ])
    expect(
      db
        .query("SELECT orphaned,script_state FROM observations WHERE id=?")
        .get(alert.notice.resultId),
    ).toEqual({ orphaned: 1, script_state: "settled" })
  } finally {
    child.kill("SIGTERM")
    await child.exited
    db?.close()
    await Promise.all([server.stop(true), otherServer.stop(true)])
    await rm(directory, { recursive: true, force: true })
  }
}, 12000)
