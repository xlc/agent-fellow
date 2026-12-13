import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { linkSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { monitorConfig, validateConfig } from "../../src/config.ts"
import {
  claimNotification,
  finishNotification,
  nextNotificationDue,
} from "../../src/core/actions.ts"
import { PROTOCOL_VERSION, type ResultFrame } from "../../src/core/protocol.ts"
import { handleResult } from "../../src/core/rules.ts"
import {
  latestMonitorReceipt,
  openCoreDatabase,
  recordMonitorFinality,
} from "../../src/db/core-repository.ts"
import {
  openStateRepository,
  readMonitorPosition,
} from "../../src/db/state-repository.ts"
import { repairMonitor } from "../../src/operator/repair-monitor.ts"
import { RpcFixture } from "../chain/rpc-fixture.ts"
import { loopback, root } from "../fixtures/service-rpc.ts"

test("a stopped monitor repair preserves receipts and replays an orphan correction after an interrupted install", async () => {
  const node = new RpcFixture()
  const server = loopback(node)
  const directory = mkdtempSync(join(tmpdir(), "fellow-repair-"))
  const genesis = node.base.hash
  const left = node.block(2, node.base)
  const right = node.block(3, node.base)
  const config = validateConfig(
    {
      chains: [
        {
          genesis,
          label: "fixture",
          rpc: `ws://127.0.0.1:${server.port}`,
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
      dataDirectory: directory,
      chatProviders: [
        {
          id: "ops",
          kind: "script",
          command: { runtime: "bun", entry: "notify.ts" },
        },
      ],
      notifications: [{ id: "ops", providerId: "ops", destination: "room" }],
      rules: [
        {
          id: "ops",
          sourceGenesis: genesis,
          checkId: "fixture-accounting",
          status: "error",
          actions: [{ kind: "notify", notificationId: "ops" }],
        },
      ],
    },
    directory,
  )
  const [chain] = config.chains
  if (!chain) throw new Error("Missing repair fixture chain")
  const { statePath } = monitorConfig(config, chain)
  const core = openCoreDatabase(join(directory, "agent.sqlite"))
  const repair = () => repairMonitor(config, genesis, AbortSignal.timeout(5000))
  const first: ResultFrame = {
    version: PROTOCOL_VERSION,
    kind: "result",
    id: `${genesis}:1:0`,
    genesis,
    sequence: 1,
    block: { hash: node.base.hash, number: node.base.number },
    checkId: "fixture-accounting",
    revision: "1",
    runtime: "fixture",
    branch: "fixture",
    outcome: { kind: "evaluated", status: "ok" },
    observedAt: 10,
  }
  const violation: ResultFrame = {
    ...first,
    id: `${genesis}:2:0`,
    sequence: 2,
    block: { hash: left.hash, number: left.number },
    outcome: {
      kind: "evaluated",
      status: "error",
      message: "fixture violation",
    },
  }
  try {
    handleResult(core, config, first, 10)
    recordMonitorFinality(core, genesis, {
      kind: "ready",
      block: first.block,
      finalized: first.block,
      sequence: 1,
    })
    handleResult(core, config, violation, 11)
    expect(nextNotificationDue(core, [genesis])).toBeNull()
    const delivery = claimNotification(core, 11)
    if (!delivery) throw new Error("Missing original notification")
    finishNotification(
      core,
      delivery.request.attemptId,
      { status: "delivered", receipt: { messageId: "original" } },
      undefined,
      12,
    )

    await expect(repair()).rejects.toThrowErrorMatchingSnapshot()
    expect(readMonitorPosition(statePath, genesis)).toBeUndefined()
    const old = openStateRepository(statePath, genesis)
    try {
      const generation = old.beginGeneration(node.base)
      old.completeGeneration(generation, node.base.hash)
      old.activateGeneration({
        expected: old.readCheckpoint(),
        generation,
        best: {
          block: node.base,
          runtimes: [],
          watch: { keys: [], mainTriePrefixes: [] },
        },
        finalized: node.base,
        changes: [],
        path: [],
        observations: [],
        results: [first],
      })
    } finally {
      old.close()
    }
    node.select(right)
    node.finalize(right)
    const backup = `${statePath}.before-repair`
    writeFileSync(backup, "previous repair backup")
    await expect(repair()).rejects.toThrowErrorMatchingSnapshot()
    expect(latestMonitorReceipt(core, genesis)).toEqual({
      sequence: violation.sequence,
      block: violation.block,
    })
    rmSync(backup)

    const stage = `${statePath}.repair`
    {
      using db = new Database(stage)
      db.run(`CREATE TRIGGER interrupt_repair BEFORE DELETE ON result_outbox
        BEGIN SELECT RAISE(ABORT, 'Fixture interrupted after core commit'); END`)
    }
    await expect(repair()).rejects.toThrowErrorMatchingSnapshot()
    expect(latestMonitorReceipt(core, genesis)).toEqual({
      sequence: 3,
      block: { hash: right.hash, number: right.number },
    })
    {
      using db = new Database(stage)
      db.run("DROP TRIGGER interrupt_repair")
    }
    linkSync(statePath, backup)
    await repair()
    expect(readMonitorPosition(statePath, genesis)).toEqual({
      sequence: 3,
      block: { hash: right.hash, number: right.number },
    })
    expect(readMonitorPosition(backup, genesis)).toEqual({
      sequence: first.sequence,
      block: first.block,
    })
    expect(
      core.native
        .query("SELECT id,orphaned FROM observations ORDER BY sequence")
        .all(),
    ).toEqual([
      { id: first.id, orphaned: 0 },
      { id: violation.id, orphaned: 1 },
      { id: `${genesis}:3:0`, orphaned: 0 },
    ])
    expect(
      core.native
        .query(
          "SELECT kind, notification_provider_id AS provider FROM actions ORDER BY rowid",
        )
        .all(),
    ).toEqual([
      { kind: "notify", provider: "ops" },
      { kind: "correction", provider: "ops" },
    ])
  } finally {
    core.close()
    server.stop(true)
    rmSync(directory, { recursive: true, force: true })
  }
})
