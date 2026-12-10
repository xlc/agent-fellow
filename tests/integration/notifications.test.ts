import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Notification, validateConfig } from "../../src/config.ts"
import {
  encodeFrame,
  MonitorReadiness,
  receiveMonitor,
} from "../../src/core/protocol.ts"
import { handleResult } from "../../src/core/rules.ts"
import { runNotification } from "../../src/core/scripts.ts"
import { openCoreDatabase } from "../../src/db/core-repository.ts"
import { actions, incidents, observations } from "../../src/db/core-schema.ts"
import {
  type NotificationRequest,
  notificationRequestSchema,
  reconcileRequest,
} from "../../src/notifications/protocol.ts"
import { monitorReplayFixture } from "../fixtures/monitor-replay.ts"

const genesis = `0x${"ab".repeat(32)}` as const
const send = {
  version: 1,
  operation: "send",
  deliveryId: "delivery",
  attemptId: "send-1",
  notificationId: "ops",
  destination: "original-room",
  genesis,
  label: "Chain",
  checkId: "issuance",
  revision: "v1",
  incidentId: "incident",
  notice: {
    kind: "alert",
    resultId: "result-1",
    block: { hash: genesis, number: 12 },
    status: "warning",
    message: "Imbalance",
    branch: { kind: "provisional" },
  },
} as const satisfies NotificationRequest

const dirs: string[] = []
function notifier(source: string): Notification {
  const cwd = mkdtempSync(join(tmpdir(), "fellow-notify-"))
  dirs.push(cwd)
  const entry = join(cwd, "notify.ts")
  writeFileSync(entry, source)
  return {
    id: "ops",
    destination: "new-room",
    credentialEnv: ["PROVIDER"],
    retry: { attempts: 2, initialDelayMs: 1, maxDelayMs: 50 },
    command: {
      runtime: "bun",
      cwd,
      entry,
      args: [],
      env: [],
      maxOutputBytes: 512,
      timeoutMs: 2000,
    },
  }
}
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})
test("reconciliation carries the original route, delivery, evidence and send attempt to the executable", async () => {
  const notification = notifier(`const r = await Bun.stdin.json()
    if(process.env.PROVIDER !== "fixture" || process.env.SIGNER || r.destination !== "original-room") process.exit(1)
    console.log(JSON.stringify(r.operation === "send" ? {status:"unknown"} :
      {status:"delivered",receipt:{messageId:[r.sendAttemptId,r.attemptId,r.notice.resultId].join("/")}}))`)
  const signal = AbortSignal.timeout(3000)
  const env = { PROVIDER: "fixture", SIGNER: "test-only" }
  expect(await runNotification(notification, send, signal, env)).toEqual({
    status: "unknown",
  })
  const reconcile = reconcileRequest(send, "lookup-2")
  expect(await runNotification(notification, reconcile, signal, env)).toEqual({
    status: "delivered",
    receipt: { messageId: "send-1/lookup-2/result-1" },
  })
  const correction: NotificationRequest = {
    ...send,
    deliveryId: "correction-1",
    notice: {
      kind: "correction",
      resultId: send.notice.resultId,
      block: send.notice.block,
      originalDeliveryId: send.deliveryId,
      originalReceipt: { messageId: "provider-id" },
      replacement: { hash: genesis, number: 13 },
    },
  }
  expect(notificationRequestSchema.parse(correction)).toEqual(correction)
})
test("a malformed or crashed send remains uncertain and a failed lookup cannot establish non-delivery", async () => {
  const signal = AbortSignal.timeout(3000)
  for (const output of [
    "process.exit(2)",
    'console.log("{}")',
    'console.log(JSON.stringify({status:"delivered",privateResponse:"raw"}))',
  ]) {
    expect(await runNotification(notifier(output), send, signal)).toEqual({
      status: "unknown",
    })
  }
  const missing = notifier("")
  missing.command.runtime = "exec"
  missing.command.entry = join(missing.command.cwd, "missing")
  expect(await runNotification(missing, send, signal)).toEqual({
    status: "permanent",
  })
  expect(
    await runNotification(missing, reconcileRequest(send, "lookup"), signal),
  ).toEqual({ status: "unknown" })
})

test("preserves an explicit retry delay and treats a timeout after spawn as uncertain", async () => {
  const signal = AbortSignal.timeout(3000)
  const retry = notifier(
    'console.log(JSON.stringify({status:"retryable",retryAfterMs:1730}))',
  )
  expect(await runNotification(retry, send, signal)).toEqual({
    status: "retryable",
    retryAfterMs: 1730,
  })
  const stall = notifier("setInterval(()=>{},1000)")
  stall.command.timeoutMs = 80
  expect(await runNotification(stall, send, signal)).toEqual({
    status: "unknown",
  })
})

function alertConfig() {
  const { result } = monitorReplayFixture()
  return validateConfig(
    {
      chains: [
        {
          genesis: result.genesis,
          label: "Fixture",
          rpc: "ws://fixture",
          checks: [
            {
              id: result.checkId,
              intervalMs: 100,
              command: { runtime: "bun", entry: "check.ts" },
            },
          ],
        },
      ],
      notifications: [
        {
          id: "ops",
          destination: "test-room",
          command: { runtime: "bun", entry: "notify.ts" },
        },
      ],
      rules: ["error", "warning"].map((status) => ({
        id: `on-${status}`,
        checkId: result.checkId,
        status,
        sourceGenesis: result.genesis,
        actions: [{ kind: "notify", notificationId: "ops" }],
      })),
    },
    ".",
  )
}

test("receipt queues one alert per surviving incident and route, retaining orphan alerts across a fork", () => {
  const { result, correction } = monitorReplayFixture()
  const config = alertConfig()
  const core = openCoreDatabase(":memory:")
  try {
    const first = {
      ...result,
      sequence: 1,
      id: "open",
      outcome: {
        kind: "evaluated" as const,
        status: "warning" as const,
        message: "Off",
      },
    }
    core.native.run(
      "CREATE TEMP TRIGGER fail_alert BEFORE INSERT ON actions BEGIN SELECT RAISE(ABORT,'queue unavailable'); END",
    )
    expect(() => handleResult(core, config, first, 123)).toThrow(
      "queue unavailable",
    )
    expect(core.db.select().from(observations).all()).toEqual([])
    expect(core.db.select().from(incidents).all()).toEqual([])
    core.native.run("DROP TRIGGER fail_alert")
    expect(handleResult(core, config, first, 123)).toBe(true)
    expect(handleResult(core, config, result, 133)).toBe(true)
    expect(handleResult(core, config, first, 155)).toBe(false)
    const read = () => core.db.select().from(actions).all()
    expect(read()).toHaveLength(1)
    expect(read()[0]).toMatchObject({
      kind: "notify",
      evidence: first.id,
      status: "pending",
      nextAttemptAt: 123,
      intent: {
        destination: "test-room",
        notice: { resultId: first.id, block: first.block, status: "warning" },
      },
    })
    handleResult(core, config, { ...correction, orphanedResultId: first.id })
    handleResult(core, config, {
      ...result,
      id: "replacement",
      sequence: 3,
      block: correction.block,
    })
    expect(read().map((a) => [a.evidence, a.status])).toEqual([
      [first.id, "pending"],
      ["replacement", "pending"],
    ])
    expect(read()[1]?.incidentId).toBe(read()[0]?.incidentId)
  } finally {
    core.close()
  }
})

test("reopening after an ACK pipe failure replays the original alert exactly once", async () => {
  const { result, correction, replacement } = monitorReplayFixture()
  const config = alertConfig()
  const directory = mkdtempSync(join(tmpdir(), "fellow-ack-"))
  dirs.push(directory)
  const path = join(directory, "agent.sqlite")
  let core = openCoreDatabase(path)
  async function* pipe(replay: boolean) {
    yield encodeFrame(result)
    if (replay) {
      yield encodeFrame(correction)
      yield encodeFrame(replacement)
    }
  }
  const connect = (
    replay: boolean,
    ack: (frame: { id: string }) => Promise<void>,
  ) =>
    receiveMonitor(pipe(replay), new MonitorReadiness(result.genesis, 1000), {
      record(frame) {
        handleResult(core, config, frame)
      },
      ack,
      onStatus() {},
    })
  try {
    await expect(
      connect(false, async () => {
        throw new Error("Lost ACK")
      }),
    ).rejects.toThrow("Lost ACK")
    core.close()
    core = openCoreDatabase(path)
    const acks: string[] = []
    await expect(
      connect(true, async (frame) => {
        acks.push(frame.id)
      }),
    ).rejects.toThrow("session-closed")
    expect(acks).toEqual([result.id, correction.id, replacement.id])
    expect(core.db.select().from(actions).all()).toMatchObject([
      { evidence: result.id, status: "pending" },
    ])
    expect(core.db.select().from(incidents).all()).toMatchObject([
      { opening: result.id, status: "orphaned" },
    ])
  } finally {
    core.close()
  }
})
