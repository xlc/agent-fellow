import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { createWriteStream } from "node:fs"
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AccountId, Blake2256 } from "@polkadot-api/substrate-bindings"
import { getTypedCodecs } from "polkadot-api"
import { assetHub } from "../../.papi/descriptors/dist/index.js"
import { assetHubV271CodeHash } from "../../checks/shared/reference-runtimes.ts"
import { inspectResult, inspectState } from "../../scripts/inspect-state.ts"
import { StorageCodecs } from "../../src/chain/codecs.ts"
import { assetHubGenesis } from "../../src/chain/polkadot-genesis.ts"
import { toHex } from "../../src/chain/rpc.ts"
import type { BlockRef } from "../../src/chain/source.ts"
import { monitorConfig, validateConfig } from "../../src/config.ts"
import type { GovernanceTarget } from "../../src/core/governance-dispatcher.ts"
import {
  type DurableFrame,
  encodeFrame,
  type MonitorFrame,
  readMonitorFrames,
} from "../../src/core/protocol.ts"
import { startService } from "../../src/core/service.ts"
import { openCoreDatabase } from "../../src/db/core-repository.ts"
import type { GovernanceView } from "../../src/governance/proposals.ts"
import { monitorLimits } from "../../src/monitor/limits.ts"
import { chopsticksFork, chopsticksStorage } from "../chain/chopsticks-fork.ts"
import { RpcFixture } from "../chain/rpc-fixture.ts"
import { otherGenesis } from "../fixtures/monitor-replay.ts"

import {
  deliveredNotifications,
  launchCli,
  loopback,
  readLog,
  root,
  scriptRoute,
  waitForCli,
} from "../fixtures/service-rpc.ts"
import { idKey } from "../reactive/fixture.ts"

function pauseFixture(genesis: string, port: number | undefined) {
  return {
    chain: {
      genesis,
      label: "fixture",
      rpc: `ws://127.0.0.1:${port}`,
      governance: {
        track: 19,
        allowProposal: true,
        proxyFor: "fixture",
        signer: {
          secretEnv: "UNSET_FIXTURE_DELEGATE",
        },
      },
      monitor: {
        invariants: [
          {
            module: join(root, "tests/fixtures/accounting-invariant.ts"),
            checks: [{ id: "fixture-accounting", category: "accounting" }],
          },
        ],
      },
    },
    rule: {
      id: "pause",
      sourceGenesis: genesis,
      checkId: "fixture-accounting",
      status: "error",
    },
    action: {
      kind: "pause",
      targetGenesis: genesis,
      propose: true,
      proposal: { id: "fixture-pause" },
    },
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
    `const deliveryId = Bun.argv[4]
    console.log(JSON.stringify({status:"delivered",receipt:{messageId:deliveryId}}))`,
  )
  const pause = pauseFixture(node.base.hash, server.port)
  const routeId = "fixture"
  const configure = (dataDirectory: string) =>
    writeFile(
      configFile,
      "export default " +
        JSON.stringify({
          dataDirectory,
          dryRun: true,
          heartbeatTimeoutMs: 2000,
          ...scriptRoute(notifier, "loopback", routeId),
          rules: [
            {
              ...pause.rule,
              actions: [
                { kind: "notify", notificationId: routeId },
                pause.action,
              ],
            },
          ],
          chains: [
            {
              ...pause.chain,
              retry: { attempts: 2, initialDelayMs: 10, maxDelayMs: 40 },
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
          details: { total: String(total) },
        },
      })
    }
    await until("baseline", () => results().length === 1)
    await checkState(node.base)
    node.announce(left)
    node.announce(right)
    const requestsBeforeFeed = node.requests.length
    node.select(left)
    node.writes(left, [
      ["0xaa01", "0x10"],
      ["0xaa03", "0x30"],
    ])
    await until("violation", () => results().length === 2)
    expect(
      node.requests
        .slice(requestsBeforeFeed)
        .filter(({ method }) => method === "state_getKeysPaged"),
    ).toEqual([])
    expect(node.finalized.hash).toBe(node.base.hash)
    await until(
      "provisional delivery",
      () => deliveredNotifications(db).length === 1,
    )
    await until(
      "unverified Pause adapter is blocked",
      () =>
        !!db
          ?.query(
            "SELECT 1 FROM actions WHERE kind='pause' AND status='blocked' AND evidence=? AND json_extract(governance_decision,'$.reason')='no-verified-runtime-adapter'",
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

test("an account reference alert retains its block evidence after a fork and restart", async () => {
  const metadata = await assetHub.getMetadata()
  const runtime = { metadata, metadataHash: toHex(Blake2256(metadata)) }
  const codecs = new StorageCodecs()
  const {
    query: { System },
  } = await getTypedCodecs(assetHub)
  const account = AccountId(0).dec(new Uint8Array(32).fill(1))
  const key = codecs.get(runtime, "System", "Account").key(account)
  const upgrade = codecs.get(runtime, "System", "LastRuntimeUpgrade").key()
  const encodedAccount = (providers: number) =>
    toHex(
      System.Account.value.enc({
        nonce: 0,
        providers,
        consumers: 2,
        sufficients: 1,
        data: { free: 1n, reserved: 0n, frozen: 0n, flags: 0n },
      }),
    )
  const directory = await mkdtemp(join(tmpdir(), "fellow-account-evidence-"))
  const storage = chopsticksStorage()
  const node = new RpcFixture({
    values: (block, _, keys) => storage.values(block, keys),
    page: (block, _, prefix, cursor, size) =>
      storage.page(block, prefix, cursor, size),
  })
  const { hash: genesis } = node.base
  const left = node.block(2, node.base)
  const right = node.block(3, node.base)
  const server = loopback(node)
  const path = join(directory, "agent.sqlite")
  const config = join(directory, "config.ts")
  const log = Bun.file(join(directory, "service.log"))
  let child: ReturnType<typeof launchCli> | undefined
  try {
    for (const block of [node.base, left, right])
      block.metadata = toHex(metadata)
    await storage.overlay(genesis, [
      [
        upgrade,
        toHex(
          System.LastRuntimeUpgrade.value.enc({
            spec_name: "fixture",
            spec_version: node.base.version,
          }),
        ),
      ],
      [key, encodedAccount(1)],
    ])
    await storage.overlay(left.hash, [[key, encodedAccount(0)]], genesis)
    await storage.overlay(right.hash, [], genesis)
    const notifier = join(directory, "notify.ts")
    await writeFile(
      notifier,
      'console.log(JSON.stringify({status:"delivered"}))',
    )
    const checkId = "account-consumer-references"
    await writeFile(
      config,
      "export default " +
        JSON.stringify({
          dataDirectory: directory,
          chains: [
            {
              genesis,
              label: "Asset Hub fixture",
              rpc: `ws://127.0.0.1:${server.port}`,
              monitor: {
                invariants: [
                  {
                    module: join(root, "checks/asset-hub/index.ts"),
                    checks: [{ id: checkId }],
                  },
                ],
              },
            },
          ],
          ...scriptRoute(notifier, "loopback"),
          rules: [
            {
              id: "account-alert",
              sourceGenesis: genesis,
              checkId,
              status: "error",
              actions: [{ kind: "notify", notificationId: "ops" }],
            },
          ],
        }),
    )
    child = launchCli(config, log)
    const until = waitForCli(() => ({ exitCode: child?.exitCode ?? null }), log)
    const readyAt = async (hash: string) =>
      (await readLog(log)).some(
        (row) => row.msg === "Chain session ready" && row.block?.hash === hash,
      )
    await until("initial account check", () => readyAt(genesis))
    using db = new Database(path, { readonly: true })
    db.exec("PRAGMA busy_timeout = 2000")
    const deliveries = () => deliveredNotifications(db)
    node.announce(left)
    node.announce(right)
    node.select(left)
    await until("provisional account alert", () => deliveries().length === 1)
    const [alert] = deliveries()
    if (alert?.notice.kind !== "alert")
      throw new Error("Expected account alert")
    const { resultId } = alert.notice
    expect(() =>
      inspectResult(path, otherGenesis, resultId),
    ).toThrowErrorMatchingSnapshot("result lookup is scoped to its chain")
    const lookup = Bun.spawnSync([
      process.execPath,
      join(root, "scripts/inspect-state.ts"),
      "--database",
      path,
      "--genesis",
      genesis,
      "--result",
      resultId,
    ])
    expect(lookup.exitCode, lookup.stderr.toString()).toBe(0)
    const evidence = JSON.parse(lookup.stdout.toString())
    expect(evidence).toMatchObject({
      orphaned: false,
      result: {
        block: { hash: left.hash, number: left.number },
        outcome: {
          status: "error",
          details: {
            count: 1,
            accounts: [{ account, providers: 0, consumers: 2 }],
            truncated: false,
          },
        },
      },
    })
    node.select(right)
    await until("account alert correction", () => deliveries().length === 2)
    expect(deliveries()[1]?.notice).toMatchObject({
      kind: "correction",
      originalDeliveryId: alert.deliveryId,
      replacement: { hash: right.hash },
    })
    const orphanedEvidence = { ...evidence, orphaned: true }
    expect(inspectResult(path, genesis, resultId)).toEqual(orphanedEvidence)
    child.kill("SIGTERM")
    expect(await child.exited).toBe(0)
    await Bun.write(log, "")
    child = launchCli(config, log)
    await until("account check after restart", () => readyAt(right.hash))
    expect(inspectResult(path, genesis, resultId)).toEqual(orphanedEvidence)
  } finally {
    child?.kill("SIGTERM")
    await child?.exited
    await server.stop(true)
    await storage.close()
    await rm(directory, { recursive: true, force: true })
  }
}, 20000)

test("voting lock reconciliation preserves a finding across a fork and restart", async () => {
  const metadata = await assetHub.getMetadata()
  const runtime = { metadata, metadataHash: toHex(Blake2256(metadata)) }
  const codecs = new StorageCodecs()
  const { query } = await getTypedCodecs(assetHub)
  const account = AccountId(0).dec(new Uint8Array(32).fill(1))
  const classes = codecs
    .get(runtime, "ConvictionVoting", "ClassLocksFor")
    .key(account)
  const locks = codecs.get(runtime, "Balances", "Locks").key(account)
  const upgrade = codecs.get(runtime, "System", "LastRuntimeUpgrade").key()
  const directory = await mkdtemp(join(tmpdir(), "fellow-voting-locks-"))
  const storage = chopsticksStorage()
  const node = new RpcFixture({
    values: (block, _, keys) => storage.values(block, keys),
    page: (block, _, prefix, cursor, size) =>
      storage.page(block, prefix, cursor, size),
  })
  node.genesisHash = assetHubGenesis
  const left = node.block(2, node.base)
  const right = node.block(3, node.base)
  const nativeLock = (amount: bigint) =>
    toHex(
      query.Balances.Locks.value.enc([
        {
          id: "0x7079636f6e766f74",
          amount,
          reasons: { type: "All", value: undefined },
        },
      ]),
    )
  const server = loopback(node)
  const path = join(directory, "agent.sqlite")
  const config = join(directory, "config.ts")
  const log = Bun.file(join(directory, "service.log"))
  let child: ReturnType<typeof launchCli> | undefined
  try {
    for (const block of [node.base, left, right]) {
      block.metadata = toHex(metadata)
      block.code = assetHubV271CodeHash
    }
    await storage.overlay(node.base.hash, [
      [
        upgrade,
        toHex(
          query.System.LastRuntimeUpgrade.value.enc({
            spec_name: "fixture",
            spec_version: node.base.version,
          }),
        ),
      ],
      [
        classes,
        toHex(query.ConvictionVoting.ClassLocksFor.value.enc([[1, 30n]])),
      ],
      [locks, nativeLock(30n)],
    ])
    await storage.overlay(left.hash, [[locks, nativeLock(10n)]], node.base.hash)
    await storage.overlay(right.hash, [], node.base.hash)
    await Bun.write(
      config,
      "export default " +
        JSON.stringify({
          dryRun: true,
          dataDirectory: directory,
          chains: [
            {
              genesis: assetHubGenesis,
              label: "Asset Hub fixture",
              rpc: `ws://127.0.0.1:${server.port}`,
              monitor: {
                invariants: [
                  {
                    module: join(root, "checks/asset-hub/index.ts"),
                    checks: [{ id: "conviction-voting-lock-coverage" }],
                  },
                ],
              },
            },
          ],
        }),
    )
    child = launchCli(config, log)
    const until = waitForCli(() => ({ exitCode: child?.exitCode ?? null }), log)
    const readyAt = async (hash: string) =>
      (await readLog(log)).some(
        (row) => row.msg === "Chain session ready" && row.block?.hash === hash,
      )
    await until("initial voting lock check", () => readyAt(node.base.hash))
    using db = new Database(path, { readonly: true })
    db.exec("PRAGMA busy_timeout = 2000")
    const resultAt = (block: BlockRef) =>
      db
        .query<{ payload: string }, [string]>(
          "SELECT payload FROM observations WHERE json_extract(payload, '$.block.hash') = ? AND json_extract(payload, '$.kind') = 'result'",
        )
        .get(block.hash)
    node.announce(left)
    node.announce(right)
    node.select(left)
    node.writes(left, [[locks, nativeLock(10n)]])
    await until("voting lock finding", () => resultAt(left) !== null)
    const { id } = JSON.parse(resultAt(left)?.payload ?? "{}")
    const finding = inspectResult(path, assetHubGenesis, id)
    expect(finding).toMatchObject({
      orphaned: false,
      result: {
        block: { hash: left.hash },
        outcome: {
          status: "error",
          details: {
            count: 1,
            accounts: [{ account, expected: "30", recorded: ["10"] }],
          },
        },
      },
    })
    node.select(right)
    await until("replacement voting lock check", () => resultAt(right) !== null)
    expect(JSON.parse(resultAt(right)?.payload ?? "{}")).toMatchObject({
      outcome: { status: "ok" },
    })
    child.kill("SIGTERM")
    expect(await child.exited).toBe(0)
    await Bun.write(log, "")
    child = launchCli(config, log)
    await until("voting lock check after restart", () => readyAt(right.hash))
    expect(inspectResult(path, assetHubGenesis, id)).toEqual({
      ...finding,
      orphaned: true,
    })
  } finally {
    child?.kill("SIGTERM")
    await child?.exited
    await server.stop(true)
    await storage.close()
    await rm(directory, { recursive: true, force: true })
  }
}, 20000)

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
        module: join(root, "tests/fixtures/accounting-invariant.ts"),
        checks: [{ id: "fixture-accounting" }],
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
        expect(exhausted).toMatchObject({
          failures: 2,
          reason: "session-closed",
        })
        expect(
          failed.find((row) => row.msg === "Restarting session"),
        ).toMatchObject({
          retry: 1,
          delay: 5,
          reason: "session-closed",
        })
        expect(
          failed
            .filter((row) => row.msg === "Monitor session failed")
            .map((row) => row.reason),
        ).toEqual(["genesis-mismatch", "genesis-mismatch"])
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
    child.kill("SIGTERM")
    expect(await child.exited).toBe(0)
    expect(
      (await readLog(log)).filter(
        (row) =>
          row.genesis === node.base.hash &&
          (row.msg === "Restarting session" ||
            row.msg === "Session restart limit reached"),
      ),
    ).toEqual([])
  } finally {
    child.kill("SIGTERM")
    await child.exited
    await server.stop(true)
    await rm(directory, { recursive: true, force: true })
  }
}, 10000)

test("repeated RPC loss reclaims each partial snapshot before the next import", async () => {
  const directory = await mkdtemp(join(tmpdir(), "fellow-import-"))
  const node = new RpcFixture()
  // Fill one group of parallel value pages, with another row still to fetch.
  const stagedRows =
    monitorLimits.snapshotBatchSize * monitorLimits.fetchConcurrency
  const original = node.block(
    2,
    node.base,
    Object.fromEntries(
      Array.from({ length: stagedRows + 1 }, (_, index) => [
        idKey(index),
        "0x01",
      ]),
    ),
  )
  const next = node.block(3, node.base, { "0xaa02": "0xff", "0xaa03": "0x02" })
  node.select(original)
  const path = join(directory, "chains", node.base.hash, "state.sqlite")
  const observations: unknown[] = []
  let disconnects = 0
  const server = loopback(node, (request) => {
    if (request.method !== "state_getKeysPaged") return false
    const [, , cursor, hash] = request.params ?? []
    if (hash !== node.best.hash) return false
    const disconnect =
      hash === original.hash && cursor === idKey(stagedRows - 1)
    if (cursor !== null && !disconnect) return false
    const db = new Database(path, { readonly: true })
    try {
      observations.push(
        ...db
          .query(`
        SELECT c.best, c.sequence, g.status, (SELECT count(*) FROM raw_storage) AS staged
        FROM monitor_checkpoint c LEFT JOIN state_generations g ON TRUE
      `)
          .all(),
      )
    } finally {
      db.close()
    }
    if (!disconnect) return false
    disconnects++
    if (disconnects === 2) node.best = next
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
    expect(
      (await readLog(log))
        .filter((row) => row.msg === "Monitor session failed")
        .map(({ genesis, reason }) => ({ genesis, reason })),
    ).toEqual([
      { genesis: node.base.hash, reason: "session-lost" },
      { genesis: node.base.hash, reason: "session-lost" },
    ])
    const probe = { best: null, sequence: 0, status: null, staged: 0 }
    const firstPage = { ...probe, status: "loading" }
    const partial = { ...firstPage, staged: stagedRows }
    expect(observations).toEqual([
      probe,
      firstPage,
      partial,
      probe,
      firstPage,
      partial,
      probe,
      firstPage,
    ])
    const core = new Database(join(directory, "agent.sqlite"), {
      readonly: true,
    })
    try {
      expect(
        core
          .query(`SELECT block_hash AS hash, json_extract(payload,'$.outcome.status') AS status,
        json_extract(payload,'$.outcome.details.total') AS total FROM observations`)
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
  const middle = node.block(2, node.base, { "0xaa00": "0x05" })
  const left = node.block(3, middle, { "0xaa01": "0xfa" })
  const right = node.block(4, middle, { "0xaa02": "0x17" })
  node.select(left)
  const server = loopback(node)
  const directory = await mkdtemp(join(tmpdir(), "fellow-blocked-pipe-"))
  const module = join(directory, "large.ts")
  await writeFile(
    module,
    `import { expect } from ${JSON.stringify(new URL("../../src/invariants/expect.ts", import.meta.url).href)}
    import { defineInvariant } from ${JSON.stringify(new URL("../../src/invariants/definition.ts", import.meta.url).href)}
    const watch={keys:[],mainTriePrefixes:["0xaa"]}
    const details="x".repeat(900000)
    export default {large:defineInvariant("warning",{revision:"1",
      declare:()=>({controls:watch,data:watch,
        select:()=>({kind:"run",key:"large",build:({computed})=>computed("result",()=>expect(1).toEqual(0,{details}))})})})}`,
  )
  const cfg = validateConfig(
    {
      dataDirectory: directory,
      chains: [
        {
          genesis: node.base.hash,
          label: "Fixture",
          rpc: `ws://127.0.0.1:${server.port}`,
          monitor: { invariants: [{ module, checks: [{ id: "large" }] }] },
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
    node.announce(middle)
    node.announce(right)
    node.select(right)
    node.finalize(middle, [left])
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
    if (!correction) throw new Error("Missing correction")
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
    const before = inspectState(config.statePath, { prefix: "0xaa", limit: 5 })
    expect(before).toMatchObject({
      best: { hash: right.hash },
      finalized: { hash: middle.hash },
      cached: { rows: [{ key: "0xaa02", value: "0x17" }], truncated: false },
    })
    const committed = seen
      .filter((f) => f.kind === "result" || f.kind === "correction")
      .map((f) => f.id)
    expect(committed).toHaveLength(3)
    // Remove one rollback edge from the stopped fixture while keeping its outbox intact.
    const fault = new Database(config.statePath)
    try {
      fault.exec("PRAGMA foreign_keys=ON")
      fault.transaction(() => {
        fault.run("DELETE FROM storage_undo WHERE target_hash=?", [right.hash])
        expect(
          fault.run("DELETE FROM applied_transitions WHERE target_hash=?", [
            right.hash,
          ]).changes,
        ).toBe(1)
      })()
    } finally {
      fault.close()
    }
    seen.length = 0
    proc = launch()
    await receiveUntilReady()
    expect(
      seen
        .filter((f) => f.kind === "result" || f.kind === "correction")
        .slice(0, 3)
        .map((f) => f.id),
    ).toEqual(committed)
    const restored = inspectState(config.statePath, {
      prefix: "0xaa",
      limit: 5,
    })
    if (!("generation" in restored) || !("generation" in before))
      throw new Error("Missing monitor generation")
    expect(restored.generation).not.toEqual(before.generation)
    expect(restored).toMatchObject({
      best: before.best,
      finalized: before.finalized,
      cached: before.cached,
    })
    const ready = seen.findIndex(
      (f) => f.kind === "health" && f.state.kind === "ready",
    )
    expect(
      seen
        .slice(0, ready)
        .filter((f) => f.kind === "correction")
        .map((f) => f.id),
    ).toEqual([correction.id])
  } finally {
    proc.child.kill("SIGKILL")
    await proc.exited
    state?.close()
    await server.stop(true)
    await rm(directory, { recursive: true, force: true })
  }
}, 18000)

test("an eligible live Pause records the missing verified runtime adapter and leaves the signer unused", async () => {
  const node = new RpcFixture()
  node.best = node.block(2, node.base, { "0xaa01": "0xff", "0xaa02": "0x03" })
  const server = loopback(node)
  const directory = await mkdtemp(join(tmpdir(), "fellow-live-pause-"))
  const config = join(directory, "config.ts")
  const corePath = join(directory, "agent.sqlite")
  const log = Bun.file(join(directory, "service.log"))
  const pause = pauseFixture(node.base.hash, server.port)
  await Bun.write(
    config,
    "export default " +
      JSON.stringify({
        dataDirectory: directory,
        dryRun: false,
        chains: [pause.chain],
        rules: [{ ...pause.rule, actions: [pause.action] }],
      }),
  )
  const child = launchCli(config, log)
  const until = waitForCli(() => child, log)
  try {
    await until("monitor startup", () => node.connections.size === 1)
    await until("unsupported runtime decision", () => {
      const view = inspectState(corePath, { limit: 5 })
      return (
        "governance" in view &&
        !!view.governance?.some(
          (x) =>
            x.status === "blocked" &&
            x.decision?.reason === "no-verified-runtime-adapter",
        )
      )
    })
    const core = new Database(corePath, { readonly: true })
    try {
      expect(core.query("SELECT count(*) AS n FROM attempts").get()).toEqual({
        n: 0,
      })
    } finally {
      core.close()
    }
  } finally {
    child.kill("SIGTERM")
    await child.exited
    await server.stop(true)
    await rm(directory, { recursive: true, force: true })
  }
})

test("service restart settles the original proposal while a superseding fork correction is delivered", async () => {
  const node = new RpcFixture()
  const left = node.block(2, node.base, { "0xaa01": "0xff", "0xaa02": "0x03" })
  const right = node.block(3, node.base, { "0xaa01": "0x01" })
  node.best = left
  const server = loopback(node)
  const directory = await mkdtemp(join(tmpdir(), "fellow-pause-restart-"))
  const pause = pauseFixture(node.base.hash, server.port)
  const notify = join(directory, "notify.ts")
  await Bun.write(
    notify,
    'const deliveryId = Bun.argv[4]; console.log(JSON.stringify({status:"delivered",receipt:{messageId:deliveryId}}))',
  )
  const config = validateConfig(
    {
      dataDirectory: directory,
      dryRun: false,
      ...scriptRoute(notify, "local"),
      chains: [
        { ...pause.chain, governance: undefined },
        {
          genesis: otherGenesis,
          label: "Governance",
          rpc: "ws://fixture",
          retry: { initialDelayMs: 10 },
          governance: { ...pause.chain.governance, allowVote: true },
        },
      ],
      rules: [
        {
          ...pause.rule,
          actions: [
            { kind: "notify", notificationId: "ops" },
            { ...pause.action, targetGenesis: otherGenesis, vote: "aye" },
          ],
        },
      ],
    },
    directory,
  )
  const core = openCoreDatabase(join(directory, "agent.sqlite"))
  const release = Promise.withResolvers<void>()
  const view: GovernanceView = {
    genesis: otherGenesis,
    blockHash: otherGenesis,
    async *pages() {
      yield { kind: "complete", blockHash: otherGenesis }
    },
    async preimage() {
      return null
    },
    async poll() {
      throw new Error("Unexpected vote lookup")
    },
  }
  const operations: string[] = []
  let broadcasts = 0
  let historyReads = 0
  const target: GovernanceTarget = {
    genesis: otherGenesis,
    async inspect(plan) {
      return {
        proposal: {
          genesis: otherGenesis,
          call: "0x0102",
          track: plan.track,
          origin: "0xaa",
          enactment: { kind: "after", blocks: 1 },
        },
        best: view,
        finalized: view,
        submission: "inline",
        current: () => true,
      }
    },
    async prepareCall(request) {
      expect(request).toHaveProperty("representation", "inline")
      operations.push(request.operation.kind)
      return { callData: "0x0102", extrinsicVersion: 4 }
    },
    signing: {
      delegate: left.hash,
      async prepare(call) {
        expect(call.callData).toBe("0x0102")
        return {
          evidence: {
            runtime: otherGenesis,
            nonce: 1,
            birth: 1,
            death: 15,
            finalizedBeforeBroadcast: { number: 2, hash: otherGenesis },
          },
          current: () => true,
          async sign() {
            return "0xf00d"
          },
        }
      },
      async broadcast() {
        broadcasts++
      },
    },
    async history(evidence) {
      historyReads++
      await release.promise
      return {
        genesis: otherGenesis,
        tip: { number: 3, hash: left.hash },
        async hashAt() {
          return otherGenesis
        },
        async block(hash) {
          return {
            block: { number: 3, hash },
            parentHash: otherGenesis,
            extrinsics: ["0xf00d"],
          }
        },
        async receipt() {
          return {
            outer: "ok",
            proxy: "ok",
            operation: evidence.operation,
            referendum: 17,
          }
        },
      }
    },
  }
  function start() {
    const stop = new AbortController()
    const cleanups: (() => void | Promise<void>)[] = []
    const done = startService(
      { config, signal: stop.signal, onClose: (fn) => cleanups.push(fn) },
      [target],
    ).finally(async () => {
      for (const fn of cleanups.reverse()) await fn()
    })
    return async () => {
      stop.abort()
      await done
    }
  }
  const deadline = AbortSignal.timeout(7000)
  async function until(f: () => boolean) {
    while (!f()) {
      deadline.throwIfAborted()
      await Bun.sleep(5)
    }
  }
  let stop = start()
  try {
    await until(
      () =>
        historyReads > 0 && deliveredNotifications(core.native).length === 1,
    )
    expect(broadcasts).toBe(1)
    await stop()
    const priorReads = historyReads
    node.best = right
    stop = start()
    await until(
      () =>
        historyReads > priorReads &&
        deliveredNotifications(core.native).length === 2,
    )
    expect(deliveredNotifications(core.native)[1]?.notice.kind).toBe(
      "correction",
    )
    expect(
      core.native
        .query("SELECT status FROM attempts WHERE signer_lane IS NOT NULL")
        .get(),
    ).toEqual({ status: "running" })
    release.resolve()
    await until(
      () =>
        core.native
          .query("SELECT 1 FROM attempts WHERE status='confirmed'")
          .get() !== null,
    )
    expect(
      core.native
        .query("SELECT status,referendum_index FROM actions WHERE kind='pause'")
        .get(),
    ).toEqual({ status: "superseded", referendum_index: 17 })
    expect(
      inspectState(join(directory, "agent.sqlite"), { limit: 5 }),
    ).toMatchObject({
      governanceAttempts: [
        {
          status: "confirmed",
          genesis: otherGenesis,
          operation: "submit",
          finalizedBlock: left.hash,
        },
      ],
    })
    expect(operations).toEqual(["submit"])
    expect(broadcasts).toBe(1)
  } finally {
    release.resolve()
    await stop()
    core.close()
    await server.stop(true)
    await rm(directory, { recursive: true, force: true })
  }
}, 10000)
