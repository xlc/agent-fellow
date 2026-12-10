import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { createWriteStream } from "node:fs"
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type { JsonRpcRequest } from "@polkadot-api/substrate-client"
import { inspectState } from "../../scripts/inspect-state.ts"
import type { BlockRef } from "../../src/chain/source.ts"
import { monitorConfig, validateConfig } from "../../src/config.ts"
import {
  type DurableFrame,
  encodeFrame,
  type MonitorFrame,
  readMonitorFrames,
} from "../../src/core/protocol.ts"
import { startService } from "../../src/core/service.ts"
import { notificationRequestSchema } from "../../src/notifications/protocol.ts"
import { chopsticksFork } from "../chain/chopsticks-fork.ts"
import { RpcFixture } from "../chain/rpc-fixture.ts"

const root = fileURLToPath(new URL("../../", import.meta.url))

function loopback(
  node: RpcFixture,
  disconnect?: (request: JsonRpcRequest<unknown[]>) => boolean,
) {
  type Socket = { rpc?: ReturnType<RpcFixture["provider"]> }
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      if (!server.upgrade(request, { data: {} }))
        return new Response(null, { status: 400 })
    },
    websocket: {
      data: {} as Socket,
      open(socket) {
        socket.data.rpc = node.provider((message) => {
          socket.send(JSON.stringify(message))
        })
      },
      message(socket, bytes) {
        const request = JSON.parse(String(bytes))
        if (disconnect?.(request)) socket.close(1001, "fixture disconnect")
        else socket.data.rpc?.send(request)
      },
      close(socket) {
        socket.data.rpc?.disconnect()
      },
    },
  })
}

function launchCli(configFile: string, log: Bun.BunFile) {
  return Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      join(root, "src/main.ts"),
      "--config",
      configFile,
    ],
    {
      stdout: "ignore",
      stderr: log,
      timeout: 12000,
    },
  )
}

async function readLog(file: Bun.BunFile) {
  // Ignore an incomplete final line while the service is writing.
  return (await file.text())
    .split("\n")
    .slice(0, -1)
    .map((line) => JSON.parse(line))
}

function deliveredNotifications(db: Database | undefined) {
  return (
    db
      ?.query<{ request: string }, []>(
        "SELECT request FROM attempts WHERE status='delivered' ORDER BY rowid",
      )
      .all()
      .map((row) => notificationRequestSchema.parse(JSON.parse(row.request))) ??
    []
  )
}

function waitForCli(
  child: () => { exitCode: number | null },
  log: Bun.BunFile,
) {
  return async (
    description: string,
    predicate: () => boolean | Promise<boolean>,
  ) => {
    const expires = performance.now() + 5000
    while (!(await predicate())) {
      if (child().exitCode !== null)
        throw new Error(
          `Service exited while waiting for ${description}: ${await log.text()}`,
        )
      if (performance.now() >= expires)
        throw new Error(`Timed out waiting for ${description}`)
      await Bun.sleep(10)
    }
  }
}

test("the service CLI records a provisional violation, corrects the orphan and resumes from disk", async () => {
  const { node, left, right, tip, reference, close } = chopsticksFork()
  const server = loopback(node)
  const directory = await mkdtemp(join(tmpdir(), "agent-fellow-service-"))
  const configFile = join(directory, "config.ts")
  const original = join(directory, "original")
  const restored = join(directory, "restored")
  const path = join(original, "agent.sqlite")
  const notifier = join(directory, "notify.ts")
  await writeFile(
    notifier,
    `const {deliveryId} = await Bun.stdin.json()
    console.log(JSON.stringify({status:"delivered",receipt:{messageId:deliveryId}}))`,
  )
  const configure = (dataDirectory: string) =>
    writeFile(
      configFile,
      "export default " +
        JSON.stringify({
          dataDirectory,
          dryRun: true,
          heartbeatTimeoutMs: 2000,
          notifications: [
            {
              id: "fixture",
              destination: "loopback",
              command: { runtime: "bun", entry: notifier },
            },
          ],
          rules: [
            {
              id: "alert",
              checkId: "fixture-accounting",
              sourceGenesis: node.base.hash,
              status: "error",
              actions: [
                { kind: "notify", notificationId: "fixture" },
                {
                  kind: "pause",
                  targetGenesis: node.base.hash,
                  propose: true,
                  proposal: { id: "fixture-pause" },
                },
              ],
            },
          ],
          chains: [
            {
              genesis: node.base.hash,
              label: "fixture",
              governance: { track: 19, allowProposal: true },
              retry: { attempts: 2, initialDelayMs: 10, maxDelayMs: 40 },
              rpc: `ws://127.0.0.1:${server.port}`,
              monitor: {
                invariants: [
                  {
                    id: "fixture-accounting",
                    category: "accounting",
                    module: join(
                      root,
                      "tests/fixtures/accounting-invariant.ts",
                    ),
                  },
                ],
              },
            },
          ],
        }),
    )
  const serviceLog = Bun.file(join(directory, "service.log"))
  await configure(original)
  let child = launchCli(configFile, serviceLog)
  let db: Database | undefined
  const until = waitForCli(() => child, serviceLog)
  try {
    // The production core finishes its migrations before it launches this RPC client.
    await until("monitor RPC connection", () => node.connections.size === 1)
    db = new Database(path, { readonly: true })
    db.exec("PRAGMA busy_timeout = 2000")
    const results = () =>
      db
        ?.query<{ payload: string; orphaned: number }, []>(
          "SELECT payload,orphaned FROM observations ORDER BY rowid",
        )
        .all()
        .map((r) => ({
          frame: JSON.parse(r.payload) as DurableFrame,
          orphaned: r.orphaned,
        })) ?? []
    const stateFile = join("chains", node.base.hash, "state.sqlite")
    const statePath = join(original, stateFile)
    const checkState = async (block: BlockRef, monitorPath = statePath) => {
      const rows = await reference(block.hash)
      const total = rows.reduce((sum, row) => sum + BigInt(row.value), 0n)
      expect(
        inspectState(monitorPath, { prefix: "0xaa", limit: 16 }),
      ).toMatchObject({
        best: { hash: block.hash },
        cached: { rows, truncated: false },
      })
      expect(results().at(-1)?.frame).toMatchObject({
        block: { hash: block.hash },
        outcome: {
          kind: "evaluated",
          status: total > 256n ? "error" : "ok",
          message: String(total),
        },
      })
    }
    await until("baseline", () => results().length === 1)
    await checkState(node.base)
    node.announce(left)
    node.announce(right)
    node.select(left)
    await until("violation", () => results().length === 2)
    expect(node.finalized.hash).toBe(node.base.hash)
    await until(
      "provisional delivery",
      () => deliveredNotifications(db).length === 1,
    )
    await until(
      "eligible Pause dry run",
      () =>
        !!db
          ?.query(
            "SELECT 1 FROM actions WHERE kind='pause' AND status='dry-run' AND evidence=?",
          )
          .get(results()[1]?.frame.id ?? ""),
    )
    const [alert] = deliveredNotifications(db)
    expect(alert).toMatchObject({
      destination: "loopback",
      notice: {
        kind: "alert",
        block: { hash: left.hash },
        branch: { kind: "provisional" },
        resultId: results()[1]?.frame.id,
      },
    })
    await checkState(left)
    node.select(right)
    await until("replacement", () => results().length === 4)
    expect(results()[1]?.orphaned).toBe(1)
    expect(results()[2]?.frame.kind).toBe("correction")
    await until(
      "fork correction delivery",
      () => deliveredNotifications(db).length === 2,
    )
    expect(deliveredNotifications(db)[1]).toMatchObject({
      notice: {
        kind: "correction",
        block: { hash: left.hash },
        replacement: { hash: right.hash },
        originalDeliveryId: alert?.deliveryId,
        originalReceipt: { messageId: alert?.deliveryId },
      },
    })
    expect(inspectState(path, { limit: 3 })).toMatchObject({
      database: "core",
      observations: [
        { kind: "result", blockHash: right.hash, status: "ok" },
        { kind: "correction", blockHash: right.hash },
        { kind: "result", blockHash: left.hash, orphaned: 1, status: "error" },
      ],
    })
    await checkState(right)
    node.announce(tip)
    node.select(tip)
    await until(
      "replacement descendant",
      () => results().at(-1)?.frame.block.hash === tip.hash,
    )
    await checkState(tip)
    node.finalize(right, [left])
    const state = new Database(statePath, { readonly: true })
    try {
      await until(
        "finalized undo pruning",
        () =>
          state
            .query("SELECT 1 FROM applied_transitions WHERE target_hash=?")
            .get(right.hash) === null,
      )
      expect(inspectState(statePath, { limit: 1 })).toMatchObject({
        finalized: { hash: right.hash },
        best: { hash: tip.hash },
      })
      expect(
        state.query("SELECT target_hash FROM applied_transitions").all(),
      ).toEqual([{ target_hash: tip.hash }])
      expect(
        state
          .query(
            "SELECT target_hash, hex(key) AS key, hex(value) AS previous FROM storage_undo",
          )
          .all(),
      ).toEqual([{ target_hash: tip.hash, key: "AA04", previous: "40" }])
    } finally {
      state.close()
    }
    node.follow({ event: "stop" })
    await until("supervised monitor replacement", () => results().length === 6)
    expect(node.connections.size).toBe(1)
    await until("ready checkpoint after monitor replacement", async () => {
      const ready = (await readLog(serviceLog)).filter(
        (line) => line.msg === "Chain session ready",
      )
      if (ready.length < 2) return false
      expect(ready).toMatchObject([
        { role: "monitor", genesis: node.base.hash },
        {
          role: "monitor",
          genesis: node.base.hash,
          block: { hash: tip.hash },
          sequence: 5,
        },
      ])
      return true
    })
    child.kill("SIGTERM")
    expect(await child.exited).toBe(0)
    const originalDeliveries = deliveredNotifications(db)
    db.close()
    db = undefined
    // Copy the entire stopped data directory, including any SQLite sidecars, to a fresh location.
    await cp(original, restored, {
      recursive: true,
      errorOnExist: true,
      force: false,
    })
    const restoredCore = join(restored, "agent.sqlite")
    expect(inspectState(restoredCore, { limit: 10 })).toEqual(
      inspectState(path, { limit: 10 }),
    )
    const restoredState = join(restored, stateFile)
    expect(inspectState(restoredState, { prefix: "0xaa", limit: 16 })).toEqual(
      inspectState(statePath, { prefix: "0xaa", limit: 16 }),
    )
    await configure(restored)
    db = new Database(restoredCore, { readonly: true })
    child = launchCli(configFile, serviceLog)
    await until("fresh result after restore", () => results().length === 7)
    await checkState(tip, restoredState)
    expect(results().at(-1)?.frame.sequence).toBe(6)
    expect(deliveredNotifications(db)).toEqual(originalDeliveries)
    expect(inspectState(path, { limit: 1 })).toMatchObject({
      observations: [{ sequence: 5 }],
    })
  } finally {
    child.kill("SIGTERM")
    await child.exited
    db?.close()
    await server.stop(true)
    await close()
    await rm(directory, { recursive: true, force: true })
  }
}, 20000)

test("the core schedules one pinned executable per interval and corrects a fork during its run", async () => {
  const node = new RpcFixture()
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
  } finally {
    stop.abort()
    await service
    for (const close of cleanups.reverse()) await close()
    db?.close()
    await server.stop(true)
    await rm(directory, { recursive: true, force: true })
  }
}, 10000)

test("a chain that never verifies its identity exhausts its restart budget without stopping another monitor", async () => {
  const node = new RpcFixture()
  const server = loopback(node)
  const directory = await mkdtemp(join(tmpdir(), "fellow-retries-"))
  const configPath = join(directory, "config.ts")
  const log = Bun.file(join(directory, "service.log"))
  const other = node.block(9, node.base).hash
  const monitor = {
    invariants: [
      {
        id: "fixture-accounting",
        module: join(root, "tests/fixtures/accounting-invariant.ts"),
      },
    ],
  }
  const chain = {
    rpc: `ws://127.0.0.1:${server.port}`,
    label: "local",
    monitor,
    retry: { attempts: 1, initialDelayMs: 5, maxDelayMs: 5 },
  }
  await Bun.write(
    configPath,
    `export default ${JSON.stringify({
      dataDirectory: directory,
      chains: [
        { ...chain, genesis: other },
        { ...chain, genesis: node.base.hash },
      ],
    })}`,
  )
  const child = launchCli(configPath, log)
  try {
    const deadline = performance.now() + 5000
    for (;;) {
      const entries = await readLog(log)
      const failed = entries.filter((row) => row.genesis === other)
      const exhausted = failed.find(
        (row) => row.msg === "Session restart limit reached",
      )
      const ready = entries.find(
        (row) =>
          row.genesis === node.base.hash && row.msg === "Chain session ready",
      )
      if (exhausted && ready) {
        expect(exhausted.failures).toBe(2)
        expect(
          failed.filter((row) => row.msg === "Starting chain session"),
        ).toHaveLength(2)
        expect(failed.some((row) => row.msg === "Chain session ready")).toBe(
          false,
        )
        expect(ready.block.hash).toBe(node.base.hash)
        break
      }
      if (performance.now() >= deadline || child.exitCode !== null)
        throw new Error("Missing independent session outcomes")
      await Bun.sleep(10)
    }
  } finally {
    child.kill("SIGTERM")
    await child.exited
    await server.stop(true)
    await rm(directory, { recursive: true, force: true })
  }
}, 10000)

test("after an offline fork the CLI corrects the delivered script alert only in its original destination", async () => {
  const node = new RpcFixture()
  const left = node.block(2, node.base)
  const right = node.block(3, node.base)
  node.select(left)
  const server = loopback(node)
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
    `const {deliveryId} = await Bun.stdin.json()
    console.log(JSON.stringify({status:"delivered",receipt:{messageId:deliveryId}}))`,
  )
  const configure = (destination: string) =>
    writeFile(
      configPath,
      `export default ${JSON.stringify({
        dataDirectory: directory,
        chains: [
          {
            genesis: node.base.hash,
            label: "Fixture",
            rpc: `ws://127.0.0.1:${server.port}`,
            checks: [
              {
                id: "external",
                intervalMs: 60000,
                command: { runtime: "bun", entry, args: [left.hash] },
              },
            ],
          },
        ],
        notifications: [
          {
            id: "ops",
            destination,
            command: { runtime: "bun", entry: notifier },
          },
        ],
        rules: [
          {
            id: "alert",
            sourceGenesis: node.base.hash,
            checkId: "external",
            status: "error",
            actions: [{ kind: "notify", notificationId: "ops" }],
          },
        ],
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
    expect(alert).toMatchObject({
      destination: "original",
      notice: { kind: "alert", block: { hash: left.hash } },
    })
    child.kill("SIGTERM")
    expect(await child.exited).toBe(0)
    node.select(right)
    await configure("new")
    child = launchCli(configPath, log)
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
    expect(deliveredNotifications(db)[1]).toMatchObject({
      destination: "original",
      notice: {
        kind: "correction",
        block: { hash: left.hash },
        replacement: { hash: right.hash },
        originalDeliveryId: alert?.deliveryId,
        originalReceipt: { messageId: alert?.deliveryId },
      },
    })
    expect(
      db
        .query("SELECT kind, destination, status FROM actions ORDER BY rowid")
        .all(),
    ).toEqual([
      { kind: "notify", destination: "original", status: "done" },
      { kind: "correction", destination: "original", status: "done" },
    ])
    expect(
      db
        .query("SELECT orphaned,script_state FROM observations WHERE id=?")
        .get(alert?.notice.resultId ?? ""),
    ).toEqual({ orphaned: 1, script_state: "settled" })
  } finally {
    child.kill("SIGTERM")
    await child.exited
    db?.close()
    await server.stop(true)
    await rm(directory, { recursive: true, force: true })
  }
}, 12000)

test("losing RPC between snapshot pages leaves the partial generation unpublished and recovers at the new head", async () => {
  const directory = await mkdtemp(join(tmpdir(), "fellow-import-"))
  const node = new RpcFixture()
  const original = node.block(2, node.base, {
    "0xaa01": "0x03",
    "0xaa02": "0x05",
  })
  const next = node.block(3, node.base, { "0xaa02": "0xff", "0xaa03": "0x02" })
  node.select(original)
  const path = join(directory, "chains", node.base.hash, "state.sqlite")
  let interrupted: unknown
  const server = loopback(node, (request) => {
    if (interrupted || request.method !== "state_getKeysPaged") return false
    if (request.params?.[2] !== "0xaa01" || request.params[3] !== original.hash)
      return false
    const db = new Database(path, { readonly: true })
    try {
      interrupted = db
        .query(`SELECT c.best,c.sequence,g.status,
        (SELECT count(*) FROM raw_storage r WHERE r.generation=g.id) AS staged
        FROM monitor_checkpoint c CROSS JOIN state_generations g WHERE g.status='loading'`)
        .get()
    } finally {
      db.close()
    }
    if (!interrupted) return false
    // The disconnected client misses the sibling best-head event.
    node.best = next
    return true
  })
  const config = join(directory, "config.ts")
  await writeFile(
    config,
    `export default ${JSON.stringify({
      dataDirectory: directory,
      chains: [
        {
          genesis: node.base.hash,
          label: "Fixture",
          rpc: `ws://127.0.0.1:${server.port}`,
          retry: { attempts: 3, initialDelayMs: 5, maxDelayMs: 20 },
          connectionTimeoutMs: 1000,
          monitor: {
            limits: { snapshotBatchSize: 1, fetchConcurrency: 1 },
            invariants: [
              {
                id: "fixture-accounting",
                module: join(root, "tests/fixtures/accounting-invariant.ts"),
              },
            ],
          },
        },
      ],
    })}`,
  )
  const log = Bun.file(join(directory, "service.log"))
  const child = launchCli(config, log)
  const until = waitForCli(() => child, log)
  try {
    await until("ready on the replacement head", async () =>
      (await readLog(log)).some(
        (row) =>
          row.msg === "Chain session ready" && row.block.hash === next.hash,
      ),
    )
    expect(interrupted).toEqual({
      best: null,
      sequence: 0,
      status: "loading",
      staged: 1,
    })
    const core = new Database(join(directory, "agent.sqlite"), {
      readonly: true,
    })
    try {
      expect(
        core
          .query(`SELECT block_hash AS hash, json_extract(payload,'$.outcome.status') AS status,
        json_extract(payload,'$.outcome.message') AS total FROM observations`)
          .all(),
      ).toEqual([{ hash: next.hash, status: "error", total: "257" }])
    } finally {
      core.close()
    }
    expect(inspectState(path, { prefix: "0xaa", limit: 10 })).toMatchObject({
      best: { hash: next.hash },
      cached: {
        rows: [
          { key: "0xaa02", value: "0xff" },
          { key: "0xaa03", value: "0x02" },
        ],
        truncated: false,
      },
    })
  } finally {
    child.kill("SIGTERM")
    await child.exited
    await server.stop(true)
    await rm(directory, { recursive: true, force: true })
  }
}, 12000)

test("a stalled monitor pipe preserves fork evidence, advances finality and replays unacknowledged corrections", async () => {
  const node = new RpcFixture()
  const left = node.block(2, node.base)
  const right = node.block(3, node.base)
  node.select(left)
  const server = loopback(node)
  const directory = await mkdtemp(join(tmpdir(), "fellow-blocked-pipe-"))
  const module = join(directory, "large.ts")
  await writeFile(
    module,
    `const watch={keys:[],mainTriePrefixes:[]}
    export default {id:"large",revision:"1",declare:()=>({controls:watch,data:watch,
      select:()=>({kind:"run",key:"large",build:({computed})=>computed("result",()=>({
        kind:"evaluated",status:"warning",message:"x".repeat(900000)
      }))})})}`,
  )
  const cfg = validateConfig(
    {
      dataDirectory: directory,
      chains: [
        {
          genesis: node.base.hash,
          label: "Fixture",
          rpc: `ws://127.0.0.1:${server.port}`,
          monitor: { invariants: [{ id: "large", module }] },
        },
      ],
    },
    directory,
  )
  const chain = cfg.chains[0]
  if (!chain) throw new Error("Missing fixture chain")
  const config = monitorConfig(cfg, chain)
  const identity = { version: 1, genesis: node.base.hash } as const
  const log = Bun.file(join(directory, "monitor.log"))
  function launch() {
    const child = spawn(
      process.execPath,
      ["--no-env-file", join(root, "src/monitor/main.ts")],
      { stdio: ["pipe", "pipe", "pipe"], timeout: 7000 },
    )
    child.stderr.pipe(
      createWriteStream(join(directory, "monitor.log"), { flags: "a" }),
    )
    const exited = once(child, "exit")
    child.stdin.write(encodeFrame({ ...identity, kind: "init", config }))
    return { child, exited }
  }
  let proc = launch()
  const until = waitForCli(() => proc.child, log)
  let state: Database | undefined
  const seen: MonitorFrame[] = []
  async function receiveUntilReady() {
    for await (const frame of readMonitorFrames(
      proc.child.stdout,
      node.base.hash,
    )) {
      seen.push(frame)
      if (frame.kind === "health" && frame.state.kind === "ready") {
        proc.child.stdin.end(encodeFrame({ ...identity, kind: "shutdown" }))
      }
    }
    expect((await proc.exited)[0]).toBe(0)
  }
  try {
    await until("monitor RPC session", () => node.connections.size === 1)
    state = new Database(config.statePath, { readonly: true })
    state.exec("PRAGMA busy_timeout = 2000")
    await until(
      "first committed result",
      () =>
        !!state?.query("SELECT 1 FROM result_outbox WHERE sequence=1").get(),
    )
    // Leave stdout unread. This result exceeds the OS pipe and stream buffers.
    node.announce(right)
    node.select(right)
    node.finalize(right, [left])
    await until("replacement selected while stdout is blocked", () =>
      node.requests.some(
        (req) =>
          req.method === "chainHead_v1_header" &&
          req.params?.[1] === right.hash,
      ),
    )
    expect(
      state?.query("SELECT sequence FROM monitor_checkpoint").get(),
    ).toEqual({ sequence: 1 })
    await receiveUntilReady()
    const result = seen.find((f) => f.kind === "result")
    expect(result?.block.hash).toBe(left.hash)
    const correction = seen.find((f) => f.kind === "correction")
    expect(correction).toMatchObject({
      orphanedResultId: result?.id,
      block: { hash: right.hash },
    })
    expect(
      seen.filter((f) => f.kind === "health" && f.state.kind === "ready"),
    ).toEqual([
      expect.objectContaining({
        state: expect.objectContaining({
          block: { hash: right.hash, number: right.number },
        }),
      }),
    ])
    expect(inspectState(config.statePath, { limit: 5 })).toMatchObject({
      best: { hash: right.hash },
      finalized: { hash: right.hash },
    })
    const committed = seen
      .filter((f) => f.kind === "result" || f.kind === "correction")
      .map((f) => f.id)
    expect(committed).toHaveLength(3)
    seen.length = 0
    proc = launch()
    await receiveUntilReady()
    expect(
      seen
        .filter((f) => f.kind === "result" || f.kind === "correction")
        .slice(0, 3)
        .map((f) => f.id),
    ).toEqual(committed)
  } finally {
    proc.child.kill("SIGKILL")
    await proc.exited
    state?.close()
    await server.stop(true)
    await rm(directory, { recursive: true, force: true })
  }
}, 18000)
