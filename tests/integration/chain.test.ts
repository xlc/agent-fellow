import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type { DurableFrame } from "../../src/core/protocol.ts"
import { RpcFixture } from "../chain/rpc-fixture.ts"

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
  const node = new RpcFixture()
  node.base.tries.get(null)?.set("0xaa01", "0x01")
  node.base.tries.get(null)?.set("0xaa02", "0xff")
  const left = node.block(2, node.base, {
    "0xaa01": "0x10",
    "0xaa02": "0xff",
    "0xaa03": "0x30",
  })
  const right = node.block(3, node.base, { "0xaa01": "0x20", "0xaa04": "0x40" })
  const server = loopback(node)
  const directory = await mkdtemp(join(tmpdir(), "agent-fellow-service-"))
  const configFile = join(directory, "config.ts")
  const path = join(directory, "agent.sqlite")
  await writeFile(
    configFile,
    "export default " +
      JSON.stringify({
        dataDirectory: directory,
        heartbeatTimeoutMs: 2000,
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
    node.select(right)
    await until("replacement", () => results().length === 4)
    expect(results()[1]?.orphaned).toBe(1)
    expect(results()[2]?.frame.kind).toBe("correction")
    expect(results()[3]?.frame).toMatchObject({
      block: { hash: right.hash },
      outcome: { status: "ok", message: "96" },
    })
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
    await rm(directory, { recursive: true, force: true })
  }
}, 20000)
