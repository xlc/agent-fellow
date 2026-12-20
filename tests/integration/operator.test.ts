import { expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Storage } from "@polkadot-api/substrate-bindings"
import { inspectResult, inspectState } from "../../scripts/inspect-state.ts"
import {
  polkadotChains,
  relayGenesis,
} from "../../src/chain/polkadot-genesis.ts"
import { bytes, toHex } from "../../src/chain/rpc.ts"
import { validateConfig } from "../../src/config.ts"
import { PROTOCOL_VERSION, type ResultFrame } from "../../src/core/protocol.ts"
import { recordScriptResult } from "../../src/core/script-observations.ts"
import {
  openCoreDatabase,
  recordFrame,
  recordObservation,
} from "../../src/db/core-repository.ts"
import { findingFingerprint } from "../../src/invariants/finding-fingerprint.ts"
import {
  type DeploymentChat,
  polkadotMonitoringConfig,
  polkadotNetworks,
} from "../../src/operator/polkadot-config.ts"
import { checkOperatorStartup } from "../../src/operator/preflight.ts"
import {
  formatOperatorStatus,
  operatorResultsPending,
  operatorStatus,
} from "../../src/operator/status.ts"
import { RpcFixture } from "../chain/rpc-fixture.ts"
import {
  monitorReplayFixture,
  otherGenesis,
} from "../fixtures/monitor-replay.ts"
import {
  launchCli,
  loopback,
  root,
  waitForCli,
} from "../fixtures/service-rpc.ts"

test("operator status shows configured suppression for the latest surviving result", async () => {
  const directory = await mkdtemp(
    join(tmpdir(), "fellow-operator-suppression-"),
  )
  const { result, correction } = monitorReplayFixture()
  const checkId = "fixture-accounting"
  const revision = "1"
  const outcome = {
    kind: "evaluated",
    status: "error",
    message: "Reviewed violation",
    fingerprint: findingFingerprint([[1]]),
  } as const
  const reviewed = { ...result, checkId, revision, outcome }
  const changed = {
    ...reviewed,
    id: "changed-finding",
    sequence: reviewed.sequence + 1,
    block: correction.block,
    outcome: { ...outcome, fingerprint: findingFingerprint([[2]]) },
  }
  const config = validateConfig(
    {
      dataDirectory: directory,
      chains: [
        {
          genesis: reviewed.genesis,
          label: "Fixture",
          rpc: "ws://fixture",
          monitor: {
            invariants: [
              {
                module: join(root, "tests/fixtures/accounting-invariant.ts"),
                checks: [{ id: checkId }],
              },
            ],
          },
        },
      ],
      knownIssues: [
        {
          id: "reviewed-finding",
          genesis: reviewed.genesis,
          checkId,
          revision,
          status: outcome.status,
          fingerprint: outcome.fingerprint,
        },
      ],
    },
    directory,
  )
  const status = () =>
    operatorStatus(config, reviewed.genesis.toUpperCase(), reviewed.observedAt)
  const database = join(directory, "agent.sqlite")
  const core = openCoreDatabase(database)
  try {
    recordFrame(core, reviewed)
    const matched = await status()
    const check = matched.chains[0]?.checks[0]
    if (!check?.result) throw new Error("Missing reviewed result")
    const { id } = check.result
    expect(check).toMatchObject({
      result: { id: reviewed.id, status: "error" },
      suppressedBy: "reviewed-finding",
    })
    expect(check.result).not.toHaveProperty("fingerprint")
    expect(formatOperatorStatus(matched)).toMatchSnapshot()

    recordFrame(core, changed)
    expect((await status()).chains[0]?.checks[0]).toMatchObject({
      result: { sequence: changed.sequence, status: "error" },
      suppressedBy: null,
    })

    recordFrame(core, {
      ...correction,
      sequence: changed.sequence + 1,
      block: reviewed.block,
      orphanedResultId: changed.id,
    })
    expect((await status()).chains[0]?.checks[0]?.suppressedBy).toBe(
      "reviewed-finding",
    )
    recordFrame(core, {
      ...correction,
      id: "orphaned-reviewed-finding",
      sequence: changed.sequence + 2,
    })
    expect((await status()).chains[0]?.checks[0]).toMatchObject({
      result: null,
      suppressedBy: null,
    })
    const { version: _version, ...storedResult } = reviewed
    expect(inspectResult(database, reviewed.genesis, id)).toEqual({
      database: "core",
      result: storedResult,
      orphaned: true,
    })
  } finally {
    core.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("operator status waits for the latest executable result during a branch recheck", async () => {
  const directory = await mkdtemp(join(tmpdir(), "fellow-operator-recheck-"))
  const node = new RpcFixture()
  const genesis = node.base.hash
  const checkId = "script-check"
  const config = validateConfig(
    {
      dataDirectory: directory,
      chains: [
        {
          genesis,
          label: "Fixture",
          rpc: "ws://fixture",
          checks: [
            {
              id: checkId,
              intervalMs: 1000,
              command: { runtime: "bun", entry: "fixture.ts" },
            },
          ],
        },
      ],
    },
    directory,
  )
  const core = openCoreDatabase(join(directory, "agent.sqlite"))
  try {
    const now = Date.now()
    const state = (id: string, value: string) =>
      core.native.run("UPDATE observations SET script_state=? WHERE id=?", [
        value,
        id,
      ])
    const record = (status: "ok" | "error") =>
      recordScriptResult(
        core,
        genesis,
        checkId,
        "1",
        node.base,
        { kind: "evaluated", status, message: status },
        now,
      )
    const lastVerified = record("ok")
    state(lastVerified, "settled")
    const pending = record("error")
    state(pending, "recheck")

    const recheck = await operatorStatus(config, genesis, now)
    expect(recheck.chains[0]?.checks[0]?.result).toBeNull()
    expect(operatorResultsPending(recheck)).toBe(true)

    state(pending, "settled")
    const ready = await operatorStatus(config, genesis, now)
    expect(ready.chains[0]?.checks[0]?.result?.id).toBe(pending)
    expect(operatorResultsPending(ready)).toBe(false)
  } finally {
    core.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("operator startup and monitoring skip child RPC outside Asset Hub", async () => {
  const node = new RpcFixture()
  node.base.tries.get("0xab")?.set("0xaa01", "0x03")
  node.base.tries.get(null)?.set("0xaa01", "0x04")
  const server = loopback(node)
  const directory = await mkdtemp(join(tmpdir(), "fellow-child-tries-"))
  const module = join(directory, "child.ts")
  const configPath = join(directory, "config.ts")
  const statePath = join(directory, "chains", node.base.hash, "state.sqlite")
  let child: ReturnType<typeof launchCli> | undefined
  try {
    await writeFile(
      module,
      `import { expect } from ${JSON.stringify(new URL("../../src/invariants/expect.ts", import.meta.url).href)}
import { defineInvariant } from ${JSON.stringify(new URL("../../src/invariants/definition.ts", import.meta.url).href)}
const empty = { keys: [], mainTriePrefixes: [] }
const check = (controls, data) => defineInvariant("error", {
  revision: "1",
  declare: () => ({
    controls, data,
    select: () => ({
      kind: "run", key: "child",
      build: ({ computed }) => computed("result", () => expect(1).toEqual(1)),
    }),
  }),
})
export default {
  childKey: check({ ...empty, keys: [{ childTrie: "0xab", key: "0xaa01" }] }, empty),
  childPrefix: check(empty, { ...empty, childTriePrefixes: [{ childTrie: "0xab", prefix: "0xaa" }] }),
}`,
    )
    const raw = {
      dataDirectory: directory,
      chains: [
        {
          genesis: node.base.hash,
          label: "Fixture",
          rpc: `ws://127.0.0.1:${server.port}`,
          monitor: {
            invariants: [
              {
                module,
                checks: [{ id: "child-key" }, { id: "child-prefix" }],
              },
              {
                module: join(root, "tests/fixtures/accounting-invariant.ts"),
                checks: [{ id: "fixture-accounting" }],
              },
            ],
          },
        },
      ],
    }
    const config = validateConfig(raw, directory)
    await checkOperatorStartup(config, AbortSignal.timeout(3000))
    await writeFile(configPath, `export default ${JSON.stringify(raw)}`)
    const log = Bun.file(join(directory, "service.log"))
    const process = launchCli(configPath, log)
    child = process
    const until = waitForCli(() => process, log)
    await until("child and main check outcomes", async () => {
      const checks = (await operatorStatus(config)).chains[0]?.checks ?? []
      return (
        checks[0]?.result?.outcome === "unsupported" &&
        checks[1]?.result?.outcome === "unsupported" &&
        checks[2]?.result?.status === "ok"
      )
    })
    const childRequests = node.requests.filter(
      ({ method, params }) =>
        method.startsWith("childstate_") ||
        (method === "chainHead_v1_storage" && params?.[3] === "0xab"),
    )
    expect(childRequests).toEqual([])
    expect(
      inspectState(statePath, { child: "0xab", prefix: "0xaa", limit: 1 }),
    ).toMatchObject({ cached: { rows: [] } })
    expect(inspectState(statePath, { prefix: "0xaa", limit: 1 })).toMatchObject(
      { cached: { rows: [{ key: "0xaa01", value: "0x04" }] } },
    )
    process.kill("SIGTERM")
    expect(await process.exited).toBe(0)
  } finally {
    child?.kill("SIGTERM")
    await child?.exited
    await server.stop(true)
    await rm(directory, { recursive: true, force: true })
  }
}, 12000)

test("the Compose config monitors every Polkadot chain and configures optional chat without signing", () => {
  const bundled = validateConfig(polkadotMonitoringConfig(), root)
  expect(bundled.chains.map(({ genesis }) => genesis).sort()).toEqual(
    [...polkadotChains].sort(),
  )
  expect(bundled.chains.map(({ rpc }) => rpc)).toMatchSnapshot()
  const checks = bundled.chains.flatMap(
    ({ genesis, monitor }) =>
      monitor?.invariants.map(({ id }) => [genesis, id]) ?? [],
  )
  expect(bundled.notifications).toEqual([])
  expect(bundled.dryRun).toBe(true)

  const endpoints = Object.fromEntries(
    polkadotNetworks.map(({ id }) => [id, { rpc: `wss://${id}.example.test` }]),
  )
  const external = validateConfig(
    polkadotMonitoringConfig({
      endpoints,
      chat: {
        kind: "slack",
        destination: "slack:C123",
        tokenEnv: "TEST_SLACK_TOKEN",
      },
    }),
    root,
  )
  expect(external.chains.map(({ rpc }) => rpc)).toEqual(
    Object.values(endpoints).map(({ rpc }) => rpc),
  )
  expect(
    external.rules.map(({ sourceGenesis, checkId }) => [
      sourceGenesis,
      checkId,
    ]),
  ).toEqual(checks)
  expect({
    providers: external.chatProviders,
    routes: external.notifications,
    rules: external.rules.map(({ id, status }) => [id, status]),
    actions: external.rules.find(
      ({ sourceGenesis }) => sourceGenesis === relayGenesis,
    )?.actions,
  }).toMatchSnapshot("chat routing")
  expect(() =>
    polkadotMonitoringConfig({
      endpoints: {
        ...endpoints,
        "asset-hub": { rpcEnv: "AGENT_FELLOW_UNSET_FIXTURE_RPC" },
      },
    }),
  ).toThrowErrorMatchingInlineSnapshot(
    `"Set AGENT_FELLOW_UNSET_FIXTURE_RPC for Asset Hub."`,
  )
})

test("operator status retains container details through startup and unreadable monitor reports", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-fellow-compose-"))
  try {
    await writeFile(
      join(directory, "docker"),
      `#!/bin/sh
case "$*" in
  *"ps --all "*)
    printf '%s\\n' '{"ID":"chat-test","Service":"agent-fellow","State":"running","OneOff":"True"}'
    if [ "$STATE" != missing ]; then
      printf '%s\\n' '{"ID":"node","Service":"asset-hub-polkadot","State":"running","Health":"starting","OneOff":"False"}'
      printf '{"ID":"monitor","Service":"agent-fellow","State":"%s","OneOff":"False"}\\n' "$STATE"
    fi ;;
  "exec monitor bun --no-env-file scripts/operator-container.ts status --json")
    printf '%s' "$SUMMARY" ;;
  *) exit 1 ;;
esac
`,
      { mode: 0o700 },
    )
    function status(state: string, summary: string) {
      const child = Bun.spawnSync(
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
            STATE: state,
            SUMMARY: summary,
          },
        },
      )
      return { code: child.exitCode, ...JSON.parse(child.stdout.toString()) }
    }
    const report = JSON.stringify({ chains: [] })
    expect(status("missing", report)).toEqual({
      code: 0,
      containers: [],
      monitor: null,
    })
    expect(status("created", report)).toMatchSnapshot("waiting for container")
    const running = status("running", report)
    expect(running).toMatchSnapshot("monitor available")
    for (const summary of ["{}", "invalid status"])
      expect(status("running", summary)).toEqual({
        ...running,
        code: 1,
        monitor: null,
      })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("local startup validates chat credentials and the Matrix device directory before RPC", async () => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "fellow-chat-"))
  const tokenEnv = "AGENT_FELLOW_FIXTURE_MATRIX_STARTUP_TOKEN"
  const previous = process.env[tokenEnv]
  const check = (chat: DeploymentChat) =>
    checkOperatorStartup(
      validateConfig(
        { ...polkadotMonitoringConfig({ chat }), dataDirectory },
        root,
      ),
      AbortSignal.timeout(1000),
      "local",
    )
  try {
    delete process.env[tokenEnv]
    await expect(
      check({ kind: "slack", destination: "slack:C123", tokenEnv }),
    ).rejects.toThrowErrorMatchingSnapshot("missing credential")
    await writeFile(join(dataDirectory, "matrix"), "not a directory")
    process.env[tokenEnv] = "fixture"
    await expect(
      check({
        kind: "matrix",
        destination: "matrix:!ops:example.test",
        tokenEnv,
        baseUrl: "https://matrix.example.test",
      }),
    ).rejects.toThrowErrorMatchingSnapshot("invalid state directory")
  } finally {
    if (previous === undefined) delete process.env[tokenEnv]
    else process.env[tokenEnv] = previous
    await rm(dataDirectory, { recursive: true, force: true })
  }
})

test("startup verifies the RPC genesis for an executable-only chain", async () => {
  const node = new RpcFixture()
  const server = loopback(node)
  const directory = await mkdtemp(join(tmpdir(), "fellow-script-startup-"))
  try {
    const entry = join(directory, "check.ts")
    await writeFile(entry, "export {}")
    const config = validateConfig(
      {
        dataDirectory: directory,
        chains: [
          {
            genesis: otherGenesis,
            label: "Executable fixture",
            rpc: `ws://127.0.0.1:${server.port}`,
            checks: [
              {
                id: "fixture",
                intervalMs: 1000,
                command: { runtime: "bun", entry },
              },
            ],
          },
        ],
      },
      directory,
    )
    await checkOperatorStartup(config, AbortSignal.timeout(3000), "local")
    expect(node.requests).toEqual([])
    await expect(
      checkOperatorStartup(config, AbortSignal.timeout(3000)),
    ).rejects.toThrowErrorMatchingInlineSnapshot(
      `"Chain Executable fixture has the wrong RPC genesis. Use an endpoint for ${otherGenesis}."`,
    )
    const [chain] = config.chains
    if (!chain) throw new Error("Missing executable fixture chain")
    chain.genesis = node.base.hash
    node.unsupportedMethod = "state_subscribeStorage"
    node.requests.length = 0
    await checkOperatorStartup(config, AbortSignal.timeout(3000))
    expect(
      node.requests.filter(
        ({ method }) =>
          method.startsWith("state_") ||
          method.startsWith("childstate_") ||
          method === "chainHead_v1_storage",
      ),
    ).toEqual([])
  } finally {
    await server.stop(true)
    await rm(directory, { recursive: true, force: true })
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
       import { polkadotMonitoringConfig } from "./src/operator/polkadot-config.ts"
       import { testChatRoute } from "./src/operator/chat-test.ts"
       const config = validateConfig(polkadotMonitoringConfig({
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

test("operator startup probes System.Account for a balance-only monitor", async () => {
  const node = new RpcFixture()
  node.genesisHash = relayGenesis
  node.base.metadata = toHex(
    await Bun.file(join(root, ".papi/metadata/relay.scale")).bytes(),
  )
  const server = loopback(node)
  const directory = await mkdtemp(join(tmpdir(), "fellow-balance-probe-"))
  const raw = {
    dataDirectory: directory,
    chains: [
      {
        genesis: relayGenesis,
        label: "Relay",
        rpc: `ws://127.0.0.1:${server.port}`,
        monitor: { balanceOutliers: { minimumDecrease: "20" } },
      },
    ],
  }
  const config = validateConfig(raw, directory)
  let child: ReturnType<typeof launchCli> | undefined
  try {
    await checkOperatorStartup(config, AbortSignal.timeout(3000))
    const page = node.requests.find(
      ({ method }) => method === "state_getKeysPaged",
    )
    expect(page?.params).toEqual([
      bytes(Storage("System")("Account").enc()),
      1,
      null,
      node.base.hash,
    ])
    const initial = await operatorStatus(config)
    expect(initial.chains[0]?.checks).toEqual([])
    expect(operatorResultsPending(initial)).toBe(true)

    const path = join(directory, "config.ts")
    const log = Bun.file(join(directory, "service.log"))
    await writeFile(path, `export default ${JSON.stringify(raw)}`)
    const service = launchCli(path, log)
    child = service
    await waitForCli(() => service, log)(
      "the balance monitor checkpoint",
      async () => !operatorResultsPending(await operatorStatus(config)),
    )
    expect(
      (await operatorStatus(config)).chains[0]?.checkpoint?.best?.hash,
    ).toBe(node.base.hash)
    node.unsupportedMethod = "state_queryStorageAt"
    await expect(
      checkOperatorStartup(config, AbortSignal.timeout(3000)),
    ).rejects.toThrowErrorMatchingInlineSnapshot(
      `"Chain Relay failed its RPC capability check. Verify chain-head, wildcard storage subscription, and pinned reads on the configured node."`,
    )
  } finally {
    child?.kill()
    await child?.exited
    server.stop(true)
    await rm(directory, { recursive: true, force: true })
  }
})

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
              module: join(root, "tests/fixtures/accounting-invariant.ts"),
              checks: [{ id: "fixture-accounting", category: "accounting" }],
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
      const {
        version: _version,
        runtime: _runtime,
        branch: _branch,
        ...payload
      } = result
      recordObservation(core, { source: "executable", payload })
      core.native.run(
        "UPDATE observations SET script_state='settled' WHERE id=?",
        [result.id],
      )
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
