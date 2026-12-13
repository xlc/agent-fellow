import type { Database } from "bun:sqlite"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type { JsonRpcRequest } from "@polkadot-api/substrate-client"
import type { ConfigInput } from "../../src/config.ts"
import { notificationRequestSchema } from "../../src/notifications/protocol.ts"
import type { RpcFixture } from "../chain/rpc-fixture.ts"

export const root = fileURLToPath(new URL("../../", import.meta.url))

export function scriptRoute(entry: string, destination: string, id = "ops") {
  return {
    chatProviders: [{ id, kind: "script", command: { runtime: "bun", entry } }],
    notifications: [{ id, providerId: id, destination }],
  } satisfies Pick<ConfigInput, "chatProviders" | "notifications">
}

export function loopback(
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

export function launchCli(
  configFile: string,
  log: Bun.BunFile,
  timeout = 12000,
) {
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
      timeout,
    },
  )
}

export async function readLog(file: Bun.BunFile) {
  // Ignore an incomplete final line while the service is writing.
  return (await file.text())
    .split("\n")
    .slice(0, -1)
    .map((line) => JSON.parse(line))
}

export function deliveredNotifications(db: Database | undefined) {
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

export function waitForCli(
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
