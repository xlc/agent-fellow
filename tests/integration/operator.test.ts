import { expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { validateConfig } from "../../src/config.ts"
import { PROTOCOL_VERSION, type ResultFrame } from "../../src/core/protocol.ts"
import { openCoreDatabase, recordFrame } from "../../src/db/core-repository.ts"
import {
  checkOperatorFiles,
  checkOperatorStartup,
} from "../../src/operator/preflight.ts"
import { assetHubStarter } from "../../src/operator/starter.ts"
import {
  formatOperatorStatus,
  operatorStatus,
} from "../../src/operator/status.ts"
import { RpcFixture } from "../chain/rpc-fixture.ts"
import { otherGenesis } from "../fixtures/monitor-replay.ts"
import {
  launchCli,
  loopback,
  root,
  waitForCli,
} from "../fixtures/service-rpc.ts"

test("the Compose starter enables local monitoring and configures optional chat without signing", () => {
  const bundled = validateConfig(assetHubStarter(), root)
  expect(bundled.chains).toHaveLength(1)
  expect(bundled.chains[0]?.rpc).toBe("ws://asset-hub-polkadot:9944")
  expect(bundled.chains[0]?.monitor?.trustStorageFeed).toBe(true)
  expect(bundled.notifications).toEqual([])
  expect(bundled.dryRun).toBe(true)

  const external = validateConfig(
    assetHubStarter({
      rpc: "wss://asset-hub.example.test",
      chat: {
        kind: "slack",
        destination: "slack:C123",
        tokenEnv: "TEST_SLACK_TOKEN",
      },
    }),
    root,
  )
  expect(external.chains[0]?.monitor?.trustStorageFeed).toBe(false)
  expect(external.chatProviders).toEqual([
    { id: "ops", kind: "slack", botTokenEnv: "TEST_SLACK_TOKEN" },
  ])
  expect(external.notifications[0]?.destination).toBe("slack:C123")

  expect(() =>
    validateConfig(
      assetHubStarter({ rpcEnv: "AGENT_FELLOW_UNSET_FIXTURE_RPC" }),
      root,
    ),
  ).toThrow("chains.0.rpc")
})

test("operator status returns container state while the monitor is waiting on node sync", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-fellow-compose-"))
  try {
    await writeFile(
      join(directory, "docker"),
      `#!/bin/sh
case "$*" in
  *"ps --all --format json")
    printf '%s\\n' '{"Service":"asset-hub-polkadot","State":"running","Health":"starting","Command":"fixture argument"}'
    printf '%s\\n' '{"Service":"agent-fellow","State":"created"}' ;;
  *) exit 1 ;;
esac
`,
      { mode: 0o700 },
    )
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "scripts/agent-fellow.ts",
        "status",
        "--json",
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          PATH: `${directory}:${process.env.PATH}`,
          AGENT_FELLOW_CONFIG: join(directory, "config.ts"),
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      child.stdout.text(),
      child.stderr.text(),
    ])
    expect(code, stderr).toBe(0)
    expect(JSON.parse(stdout)).toEqual({
      containers: [
        { Service: "asset-hub-polkadot", State: "running", Health: "starting" },
        { Service: "agent-fellow", State: "created" },
      ],
      monitor: null,
    })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("local startup checks report missing chat credentials before opening RPC", async () => {
  const dataDirectory = await mkdtemp(
    join(tmpdir(), "agent-fellow-credentials-"),
  )
  try {
    const config = validateConfig(
      {
        ...assetHubStarter({
          chat: {
            kind: "slack",
            destination: "slack:C123",
            tokenEnv: "AGENT_FELLOW_UNSET_FIXTURE_TOKEN",
          },
        }),
        dataDirectory,
      },
      root,
    )
    await expect(
      checkOperatorFiles(config, AbortSignal.timeout(1_000)),
    ).rejects.toThrow("requires AGENT_FELLOW_UNSET_FIXTURE_TOKEN")
  } finally {
    await rm(dataDirectory, { recursive: true, force: true })
  }
})

test.each([true, false])(
  "a setup test requires a plain message receipt (receipt: %s)",
  async (hasReceipt) => {
    const messages: Array<Record<string, unknown>> = []
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        if (new URL(request.url).pathname !== "/chat.postMessage")
          return new Response(null, { status: 404 })
        messages.push(
          request.headers.get("content-type")?.includes("application/json")
            ? ((await request.json()) as Record<string, unknown>)
            : Object.fromEntries(new URLSearchParams(await request.text())),
        )
        return Response.json(
          hasReceipt ? { ok: true, ts: "1.2" } : { ok: true },
        )
      },
    })
    try {
      const subprocess = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          "-e",
          `import { validateConfig } from "./src/config.ts"
       import { assetHubStarter } from "./src/operator/starter.ts"
       import { testChatRoute } from "./src/operator/chat-test.ts"
       const config = validateConfig(assetHubStarter({
         chat: { kind: "slack", destination: "slack:C123", tokenEnv: "OPERATOR_FIXTURE_TOKEN" }
       }), ".")
       await testChatRoute(config, "ops")`,
        ],
        {
          cwd: root,
          env: {
            SLACK_API_URL: `${server.url.origin}/`,
            OPERATOR_FIXTURE_TOKEN: "fixture",
          },
          stdout: "ignore",
          stderr: "pipe",
          timeout: 4_000,
        },
      )
      const error = await subprocess.stderr.text()
      expect(await subprocess.exited, error).toBe(hasReceipt ? 0 : 1)
      if (!hasReceipt) expect(error).toContain("Could not confirm delivery")
      expect(messages).toHaveLength(1)
      expect(messages[0]).toMatchObject({
        channel: "C123",
        text: expect.stringContaining("agent-fellow setup test"),
      })
      expect(messages[0]).not.toHaveProperty("blocks")
    } finally {
      server.stop(true)
    }
  },
)

test("operator startup probes declared storage, reports first results, and reopens the checkpoint", async () => {
  const node = new RpcFixture()
  let probed = false
  const server = loopback(node, ({ method, params }) => {
    if (
      method === "state_getKeysPaged" &&
      params?.[0] === "0xaa" &&
      params[1] === 1
    )
      probed = true
    return false
  })
  const directory = await mkdtemp(join(tmpdir(), "agent-fellow-operator-"))
  const raw = {
    dataDirectory: join(directory, "state"),
    chains: [
      {
        genesis: node.base.hash,
        label: "Fixture",
        rpc: `ws://127.0.0.1:${server.port}`,
        connectionTimeoutMs: 1_000,
        monitor: {
          invariants: [
            {
              id: "fixture-accounting",
              module: join(root, "tests/fixtures/accounting-invariant.ts"),
              category: "accounting",
            },
          ],
        },
      },
    ],
  }
  const config = validateConfig(raw, directory)
  const path = join(directory, "config.ts")
  const signal = AbortSignal.timeout(8_000)
  let process: ReturnType<typeof launchCli> | undefined
  try {
    const mismatch = validateConfig(
      {
        ...raw,
        chains: raw.chains.map((chain) => ({
          ...chain,
          genesis: otherGenesis,
        })),
      },
      directory,
    )
    await expect(checkOperatorStartup(mismatch, signal)).rejects.toThrow(
      "wrong RPC genesis",
    )

    const rejectedDirectory = join(directory, "existing-file")
    await writeFile(rejectedDirectory, "file")
    const unwritable = validateConfig(
      { ...raw, dataDirectory: rejectedDirectory },
      directory,
    )
    await expect(checkOperatorStartup(unwritable, signal)).rejects.toThrow(
      "dataDirectory is not writable",
    )
    await checkOperatorStartup(config, signal)
    expect(probed).toBe(true)
    expect(
      (await operatorStatus(config)).chains[0]?.checks[0]?.result,
    ).toBeNull()

    await writeFile(path, `export default ${JSON.stringify(raw)}`)
    const next = node.block(2, node.base, { "0xaa01": "0x01" })
    let sequence = 0
    for (const expected of [node.base, next]) {
      probed = false
      node.select(expected)
      const log = Bun.file(join(directory, `service-${expected.number}.log`))
      process = launchCli(path, log)
      const child = process
      const until = waitForCli(() => child, log)
      await until("operator status shows a committed outcome", async () => {
        const status = (await operatorStatus(config)).chains[0]
        return (
          status?.checkpoint?.best?.hash === expected.hash &&
          status.checks[0]?.result?.blockHash === expected.hash &&
          status.checks[0]?.result?.status === "ok"
        )
      })
      const status = await operatorStatus(config)
      expect(
        status.chains[0]?.checkpoint?.sequence ?? 0,
      ).toBeGreaterThanOrEqual(sequence)
      expect(status.chains[0]?.checks[0]?.checkpointState).toBe("aligned")
      expect(probed).toBe(true)
      expect(formatOperatorStatus(status)).toContain(
        "fixture-accounting (1) — ok",
      )
      sequence = status.chains[0]?.checkpoint?.sequence ?? 0
      child.kill()
      expect(await child.exited).toBe(0)
    }
    expect(sequence).toBeGreaterThan(0)
    const stale = await operatorStatus(
      config,
      node.base.hash,
      Date.now() + 60_000,
    )
    expect(stale.chains[0]?.checks[0]?.stale).toBe(true)
    const beforeResult = await operatorStatus(config, node.base.hash, 0)
    expect(beforeResult.chains[0]?.checks[0]?.stale).toBe(true)

    const core = openCoreDatabase(join(config.dataDirectory, "agent.sqlite"))
    try {
      const result: ResultFrame = {
        version: PROTOCOL_VERSION,
        kind: "result",
        id: "previous-script-source",
        checkId: "fixture-accounting",
        revision: "1",
        genesis: node.base.hash,
        sequence: sequence + 1,
        block: { number: next.number, hash: next.hash },
        runtime: null,
        branch: null,
        observedAt: Date.now(),
        outcome: { kind: "execution-error", message: "Previous script source" },
      }
      recordFrame(core, result, { scriptState: "settled" })
      expect((await operatorStatus(config)).chains[0]?.checks[0]).toMatchObject(
        {
          result: { status: "ok", sequence },
          checkpointState: "aligned",
        },
      )
      recordFrame(core, {
        ...result,
        id: "monitor-ahead",
        sequence: sequence + 2,
        outcome: { kind: "unsupported", reason: "New runtime layout" },
      })
      const ahead = await operatorStatus(config)
      expect(ahead.chains[0]?.checks[0]).toMatchObject({
        result: { outcome: "unsupported" },
        checkpointState: "core-ahead",
      })
      expect(formatOperatorStatus(ahead)).toContain("unsupported")
    } finally {
      core.close()
    }
    server.stop(true)
    await expect(checkOperatorStartup(config, signal)).rejects.toThrow(
      "could not initialize RPC",
    )
  } finally {
    process?.kill()
    await process?.exited
    server.stop(true)
    await rm(directory, { recursive: true, force: true })
  }
})
