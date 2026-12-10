import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { inspectState } from "../../scripts/inspect-state.ts"
import type { DurableFrame } from "../../src/core/protocol.ts"
import { notificationRequestSchema } from "../../src/notifications/protocol.ts"
import { chopsticksFork } from "../chain/chopsticks-fork.ts"
import type { RpcFixture } from "../chain/rpc-fixture.ts"

const root = fileURLToPath(new URL("../../", import.meta.url))

function loopback(node: RpcFixture) {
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
        socket.data.rpc?.send(JSON.parse(String(bytes)))
      },
      close(socket) {
        socket.data.rpc?.disconnect()
      },
    },
  })
}

test("the service CLI records a provisional violation, corrects the orphan and resumes from disk", async () => {
  const { node, left, right, close } = chopsticksFork()
  const server = loopback(node)
  const directory = await mkdtemp(join(tmpdir(), "agent-fellow-service-"))
  const configFile = join(directory, "config.ts")
  const path = join(directory, "agent.sqlite")
  const notifier = join(directory, "notify.ts")
  await writeFile(
    notifier,
    `const {deliveryId} = await Bun.stdin.json()
    console.log(JSON.stringify({status:"delivered",receipt:{messageId:deliveryId}}))`,
  )
  await writeFile(
    configFile,
    "export default " +
      JSON.stringify({
        dataDirectory: directory,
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
            actions: [{ kind: "notify", notificationId: "fixture" }],
          },
        ],
        chains: [
          {
            genesis: node.base.hash,
            label: "fixture",
            retry: { attempts: 2, initialDelayMs: 10, maxDelayMs: 40 },
            rpc: `ws://127.0.0.1:${server.port}`,
            monitor: {
              invariants: [
                {
                  id: "fixture-accounting",
                  category: "accounting",
                  module: join(root, "tests/fixtures/accounting-invariant.ts"),
                },
              ],
            },
          },
        ],
      }),
  )
  const launch = () =>
    Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        join(root, "src/main.ts"),
        "--config",
        configFile,
      ],
      { stdout: "ignore", stderr: "pipe", timeout: 12000 },
    )
  let child = launch()
  let db: Database | undefined
  async function until(
    description: string,
    predicate: () => boolean | Promise<boolean>,
  ) {
    const expires = performance.now() + 5000
    while (!(await predicate())) {
      if (child.exitCode !== null)
        throw new Error(
          `Service exited while waiting for ${description}: ${await new Response(child.stderr).text()}`,
        )
      if (performance.now() >= expires)
        throw new Error(`Timed out waiting for ${description}`)
      await Bun.sleep(10)
    }
  }
  try {
    await until("core database", () => Bun.file(path).exists())
    db = new Database(path, { readonly: true })
    db.exec("PRAGMA busy_timeout = 2000")
    await until(
      "receipt schema",
      () =>
        !!db
          ?.query("SELECT name FROM sqlite_schema WHERE name='observations'")
          .get(),
    )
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
    await until("baseline", () => results().length === 1)
    expect(results()[0]?.frame).toMatchObject({
      outcome: {
        status: "ok",
        message: "256",
      },
    })
    node.announce(left)
    node.announce(right)
    node.select(left)
    await until("violation", () => results().length === 2)
    expect(results()[1]?.frame).toMatchObject({
      block: { hash: left.hash },
      outcome: { status: "error", message: "319" },
    })
    expect(node.finalized.hash).toBe(node.base.hash)
    const deliveries = () =>
      db
        ?.query<{ request: string }, []>(
          "SELECT request FROM attempts WHERE status='delivered' ORDER BY rowid",
        )
        .all()
        .map((row) =>
          notificationRequestSchema.parse(JSON.parse(row.request)),
        ) ?? []
    await until("provisional delivery", () => deliveries().length === 1)
    const [alert] = deliveries()
    expect(alert).toMatchObject({
      destination: "loopback",
      notice: {
        kind: "alert",
        block: { hash: left.hash },
        branch: { kind: "provisional" },
        resultId: results()[1]?.frame.id,
      },
    })
    node.select(right)
    await until("replacement", () => results().length === 4)
    expect(results()[1]?.orphaned).toBe(1)
    expect(results()[2]?.frame.kind).toBe("correction")
    expect(results()[3]?.frame).toMatchObject({
      block: { hash: right.hash },
      outcome: { status: "ok", message: "96" },
    })
    await until("fork correction delivery", () => deliveries().length === 2)
    expect(deliveries()[1]).toMatchObject({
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
    node.finalize(right, [left])
    node.follow({ event: "stop" })
    await until("supervised monitor replacement", () => results().length === 5)
    expect(node.connections.size).toBe(1)
    child.kill("SIGTERM")
    expect(await child.exited).toBe(0)
    child = launch()
    await until("fresh result after restart", () => results().length === 6)
    expect(results()[5]?.frame).toMatchObject({
      block: { hash: right.hash },
      sequence: 5,
      outcome: { status: "ok", message: "96" },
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
