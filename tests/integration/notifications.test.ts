import { afterEach, expect, test } from "bun:test"
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { type ScriptProvider, validateConfig } from "../../src/config.ts"
import {
  claimNotification,
  finishNotification,
  recoverNotifications,
} from "../../src/core/actions.ts"
import { NotificationDispatcher } from "../../src/core/notification-dispatcher.ts"
import { handleResult } from "../../src/core/rules.ts"
import {
  runBundledNotification,
  runScriptNotification as runScript,
} from "../../src/core/scripts.ts"
import { openDatabase } from "../../src/db/connection.ts"
import { openCoreDatabase } from "../../src/db/core-repository.ts"
import {
  actions,
  attempts,
  incidents,
  observations,
} from "../../src/db/core-schema.ts"
import {
  type NotificationInput,
  type NotificationRequest,
  type NotificationResult,
  reconcileRequest,
} from "../../src/notifications/protocol.ts"
import { testChatRoute } from "../../src/operator/chat-test.ts"
import { polkadotMonitoringConfig } from "../../src/operator/polkadot-config.ts"
import { monitorReplayFixture } from "../fixtures/monitor-replay.ts"

const genesis = `0x${"ab".repeat(32)}` as const
const send = {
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
    isRepeated: false,
    message: "Imbalance",
    branch: { kind: "provisional" },
  },
} as const satisfies NotificationRequest

const dirs: string[] = []
function notifier(source: string): ScriptProvider {
  const cwd = mkdtempSync(join(tmpdir(), "fellow-notify-"))
  dirs.push(cwd)
  const entry = join(cwd, "notify.ts")
  writeFileSync(entry, source)
  return {
    id: "ops",
    kind: "script",
    credentialEnv: ["PROVIDER"],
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
test("the notifier receives literal arguments and reconciles by the same delivery ID", async () => {
  const delivery = {
    ...send,
    destination: "--ops room; untouched",
    notice: { ...send.notice, message: "Imbalance \0 literal" },
  }
  const expected = {
    flag: "--fixture",
    token: "fixture",
    destination: delivery.destination,
    included: [
      `Observed block #${delivery.notice.block.number}`,
      `Result ${delivery.notice.resultId}`,
      delivery.notice.message.replace("\0", "�"),
    ],
  }
  const notification = notifier(`const expected = ${JSON.stringify(expected)}
    const [flag, operation, destination, deliveryId, message, extra] = Bun.argv.slice(2)
    if (process.env.PROVIDER !== expected.token || process.env.SIGNER || flag !== expected.flag) process.exit(1)
    if (destination !== expected.destination || extra !== undefined || await Bun.stdin.text() !== "") process.exit(1)
    if (operation === "send") {
      if (!expected.included.every(part => message?.includes(part))) process.exit(1)
    } else if (operation !== "reconcile" || message !== undefined) process.exit(1)
    console.log(JSON.stringify({status:"delivered",receipt:{messageId:operation + "/" + deliveryId}}))`)
  notification.command.args = [expected.flag]
  const signal = AbortSignal.timeout(3000)
  const env = { PROVIDER: expected.token, SIGNER: "test-only" }
  expect(await runScript(notification, delivery, signal, env)).toEqual({
    status: "delivered",
    receipt: { messageId: `send/${delivery.deliveryId}` },
  })
  const reconcile = reconcileRequest(delivery, "lookup-2")
  expect(await runScript(notification, reconcile, signal, env)).toEqual({
    status: "delivered",
    receipt: { messageId: `reconcile/${delivery.deliveryId}` },
  })
})
test("invalid destinations and missing commands fail before sending", async () => {
  const notification = notifier(
    'console.log(JSON.stringify({status:"delivered"}))',
  )
  const signal = AbortSignal.timeout(3000)
  const missing = notifier("")
  missing.command.runtime = "exec"
  missing.command.entry = join(missing.command.cwd, "missing")
  for (const [provider, destination] of [
    [notification, "room\0other"],
    [notification, "room\uD800"],
    [missing, send.destination],
  ] as const) {
    const request = { ...send, destination }
    expect(await runScript(provider, request, signal)).toEqual({
      status: "permanent",
    })
    expect(
      await runScript(provider, reconcileRequest(request, "lookup"), signal),
    ).toEqual({ status: "unknown" })
  }
})

test("a crashed, malformed or timed-out send remains uncertain, while a retry receipt keeps its delay", async () => {
  const signal = AbortSignal.timeout(3000)
  for (const output of [
    "process.exit(2)",
    'console.log("{}")',
    'console.log(JSON.stringify({status:"delivered",privateResponse:"raw"}))',
  ]) {
    expect(await runScript(notifier(output), send, signal)).toEqual({
      status: "unknown",
    })
  }
  const retryAfterMs = 1730
  const retry = notifier(
    `console.log(JSON.stringify({status:"retryable",retryAfterMs:${retryAfterMs}}))`,
  )
  expect(await runScript(retry, send, signal)).toEqual({
    status: "retryable",
    retryAfterMs,
  })
  const stall = notifier("setInterval(()=>{},1000)")
  const cancelled = AbortSignal.abort()
  await expect(runScript(stall, send, cancelled)).rejects.toBe(cancelled.reason)
  stall.command.timeoutMs = 80
  expect(await runScript(stall, send, signal)).toEqual({
    status: "unknown",
  })
})

function alertConfig(errorIntervalMs?: number) {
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
      chatProviders: [
        {
          id: "ops",
          kind: "script",
          command: { runtime: "bun", entry: "notify.ts" },
        },
      ],
      notifications: [
        { id: "ops", providerId: "ops", destination: "test-room" },
      ],
      rules: ["error", "warning"].map((status) => ({
        id: `on-${status}`,
        checkId: result.checkId,
        status,
        sourceGenesis: result.genesis,
        actions: [
          {
            kind: "notify",
            notificationId: "ops",
            repeat:
              status === "error" && errorIntervalMs !== undefined
                ? { kind: "interval", intervalMs: errorIntervalMs }
                : undefined,
          },
        ],
      })),
    },
    ".",
  )
}

test("alerts and corrections proceed during a slow log delivery", async () => {
  const core = openCoreDatabase(":memory:")
  const config = alertConfig()
  const provider =
    notifier(`const [operation, destination, deliveryId, text] = process.argv.slice(2)
if (destination === "logs") {
  if (operation !== "send" || !deliveryId || text !== "Log batch") process.exit(1)
  await Bun.write("log-started", "started")
  while (!(await Bun.file("release-log").exists())) await Bun.sleep(5)
} else {
  const name = text.startsWith("Fork correction") ? "correction" : "alert"
  await Bun.write(name, text)
}
console.log(JSON.stringify({ status: "delivered" }))`)
  config.chatProviders.splice(0, 1, { ...provider, id: "ops" })
  const route = config.notifications[0]
  if (!route) throw new Error("Missing test route")
  config.notifications.push({ ...route, id: "logs", destination: "logs" })
  const dispatcher = new NotificationDispatcher(core, config)
  const stop = new AbortController()
  const timeout = AbortSignal.timeout(3000)
  const read = async (name: string) => {
    const file = Bun.file(join(provider.command.cwd, name))
    while (!(await file.exists())) {
      timeout.throwIfAborted()
      await Bun.sleep(5)
    }
    return file.text()
  }
  let worker: Promise<void> | undefined
  const slow = dispatcher.sendLog("logs", "Log batch", stop.signal)
  try {
    await read("log-started")
    const { result, correction } = monitorReplayFixture()
    handleResult(core, config, { ...result, observedAt: Date.now() })
    expect(
      await dispatcher.sendLog("logs", "Defer this batch", stop.signal),
    ).toBeUndefined()
    worker = dispatcher.run(stop.signal)
    await read("alert")
    handleResult(core, config, correction)
    dispatcher.notify()
    await read("correction")
    await Bun.write(join(provider.command.cwd, "release-log"), "done")
    expect(await slow).toBe(true)
    expect(
      core.db
        .select()
        .from(actions)
        .all()
        .map(({ kind }) => kind)
        .sort(),
    ).toEqual(["correction", "notify"])
  } finally {
    stop.abort()
    await Promise.allSettled([slow, worker])
    core.close()
  }
})

test("receipt queues one alert per surviving incident, route, and severity by default", () => {
  const { result, correction } = monitorReplayFixture()
  const config = alertConfig()
  const core = openCoreDatabase(":memory:")
  try {
    const first = { ...result, sequence: 1, id: "open" }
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
        notice: {
          resultId: first.id,
          block: first.block,
          status: "error",
          isRepeated: false,
        },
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

test("reminders use severity-specific delivery history and identify themselves to the executable", async () => {
  const directory = mkdtempSync(join(tmpdir(), "fellow-reminder-"))
  dirs.push(directory)
  const path = join(directory, "agent.sqlite")
  let core = openCoreDatabase(path)
  const config = alertConfig(100)
  const { result, correction } = monitorReplayFixture()
  let sequence = 0
  function receive(
    status: "warning" | "error" | "ok",
    observedAt: number,
    receivedAt = observedAt,
  ) {
    sequence++
    handleResult(
      core,
      config,
      {
        ...result,
        id: `result-${sequence}`,
        sequence,
        block: {
          number: result.block.number + sequence,
          hash: `0x${sequence.toString(16).padStart(64, "0")}`,
        },
        observedAt,
        outcome: { kind: "evaluated", status, message: status },
      },
      receivedAt,
    )
  }
  function claim(
    now: number,
    status: "warning" | "error",
    isRepeated: boolean,
  ) {
    const request = claimNotification(core, now)?.request
    if (!request) throw new Error("Missing alert")
    expect(request.notice).toMatchObject({ kind: "alert", status, isRepeated })
    return request
  }
  function finish(
    request: NotificationRequest,
    now: number,
    outcome: NotificationResult = { status: "delivered" },
  ) {
    expect(
      finishNotification(core, request.attemptId, outcome, retry, now),
    ).toBe(true)
  }
  const executable =
    notifier(`const [operation, , , message] = Bun.argv.slice(2)
    if (operation === "send" && !message?.startsWith("Invariant error reminder")) process.exit(1)
    console.log(JSON.stringify(operation === "reconcile"
      ? {status:"delivered",receipt:{messageId:"reminder"}}
      : {status:"unknown"}))`)
  const signal = AbortSignal.timeout(3000)
  try {
    receive("warning", 1000)
    const warning = claim(1000, "warning", false)
    finish(warning, 1010)

    receive("error", 1200)
    const error = claim(1200, "error", false)
    finish(error, 1250, { status: "permanent" })
    expect(error.incidentId).toBe(warning.incidentId)
    receive("warning", 1251)
    expect(claimNotification(core, 1251)).toBeNull()

    core.close()
    core = openCoreDatabase(path)
    receive("error", 1349)
    expect(claimNotification(core, 1349)).toBeNull()
    receive("error", 1350, 1350 + config.freshnessMs + 1)
    expect(claimNotification(core, 1350 + config.freshnessMs + 1)).toBeNull()

    receive("error", 32_000)
    const reminder = claim(32_000, "error", true)
    finish(reminder, 32_001, { status: "retryable" })
    receive("error", 32_100)
    expect(claimNotification(core, 32_100)).toBeNull()
    receive("error", 32_101)
    const retried = claim(32_101, "error", true)
    expect(retried.deliveryId).toBe(reminder.deliveryId)
    const uncertain = await runScript(executable, retried, signal)
    expect(uncertain).toEqual({ status: "unknown" })
    finish(retried, 32_102, uncertain)
    receive("error", 32_103)
    const reconciliation = claim(32_103, "error", true)
    expect(reconciliation.operation).toBe("reconcile")
    const receipt = await runScript(executable, reconciliation, signal)
    expect(receipt).toEqual({
      status: "delivered",
      receipt: { messageId: "reminder" },
    })
    finish(reconciliation, 32_104, receipt)
    expect(claimNotification(core, 32_104)).toBeNull()

    receive("error", 32_204)
    finish(claim(32_204, "error", true), 32_205, { status: "permanent" })
    receive("error", 32_206)
    expect(claimNotification(core, 32_206)).toBeNull()
    receive("error", 32_305)
    const nextReminder = claim(32_305, "error", true)
    finish(nextReminder, 32_306)

    handleResult(
      core,
      config,
      {
        ...correction,
        orphanedResultId: `result-${sequence}`,
        sequence: ++sequence,
      },
      32_307,
    )
    receive("error", 32_308)
    const followUp = claimNotification(core, 32_308)?.request
    if (!followUp) throw new Error("Missing reminder correction")
    expect(followUp.notice).toMatchObject({
      kind: "correction",
      originalDeliveryId: nextReminder.deliveryId,
    })
    finish(followUp, 32_308)
    expect(claimNotification(core, 32_308)).toBeNull()

    receive("ok", 32_309)
    receive("error", 32_310)
    const recurrence = claim(32_310, "error", false)
    expect(recurrence.incidentId).not.toBe(error.incidentId)
  } finally {
    core.close()
  }
})

const retry = { attempts: 1, initialDelayMs: 100, maxDelayMs: 200 }
test.each(["before claim", "during send", "after acceptance"] as const)(
  "fork %s preserves the original delivery and queues only necessary follow-ups",
  (timing) => {
    const core = openCoreDatabase(":memory:")
    const { result, correction } = monitorReplayFixture()
    const config = alertConfig()
    const fork = () => {
      handleResult(core, config, correction, 20)
      handleResult(
        core,
        config,
        {
          ...result,
          id: "replacement",
          block: correction.block,
          sequence: correction.sequence,
        },
        20,
      )
    }
    try {
      handleResult(core, config, result, 10)
      if (timing === "before claim") {
        // Leave the replacement out of the due queue until the original has been claimed.
        handleResult(core, config, correction, 20)
      }
      const request = claimNotification(core, 20)?.request
      if (!request) throw new Error("Missing due alert")
      expect(request.notice).toMatchObject({
        kind: "alert",
        resultId: result.id,
        block: result.block,
        branch:
          timing === "before claim"
            ? { kind: "orphaned", replacement: correction.block }
            : { kind: "provisional" },
      })
      if (timing === "during send") fork()
      expect(
        finishNotification(
          core,
          request.attemptId,
          { status: "delivered", receipt: { messageId: "accepted-7" } },
          retry,
          21,
        ),
      ).toBe(true)
      expect(
        finishNotification(
          core,
          request.attemptId,
          { status: "delivered" },
          retry,
          22,
        ),
      ).toBe(false)
      if (timing === "after acceptance") fork()
      const next = claimNotification(core, 25)?.request ?? null
      if (timing === "before claim") expect(next).toBeNull()
      else {
        if (!next) throw new Error("Missing correction")
        expect(next.destination).toBe(request.destination)
        expect(next.notice).toEqual({
          kind: "correction",
          originalDeliveryId: request.deliveryId,
          resultId: result.id,
          block: result.block,
          originalReceipt: { messageId: "accepted-7" },
          replacement: correction.block,
        })
        expect(claimNotification(core, 25)?.request.notice).toMatchObject({
          kind: "alert",
          resultId: "replacement",
        })
        expect(claimNotification(core, 25)).toBeNull()
      }
    } finally {
      core.close()
    }
  },
)

test("an uncertain send gets one read-only lookup, even if the source forks or the route changes", () => {
  const core = openCoreDatabase(":memory:")
  const { result, correction } = monitorReplayFixture()
  const config = alertConfig()
  try {
    handleResult(core, config, result, 100)
    const send = claimNotification(core, 100)?.request
    if (send?.operation !== "send") throw new Error("Missing send")
    finishNotification(core, send.attemptId, { status: "unknown" }, retry, 101)
    const route = config.notifications[0]
    if (!route) throw new Error("Missing route")
    route.destination = "new-room"
    handleResult(core, config, correction, 102)
    const lookup = claimNotification(core, 105)?.request
    if (!lookup) throw new Error("Missing lookup")
    expect(lookup).toEqual(reconcileRequest(send, lookup.attemptId))
    expect(claimNotification(core, 105)).toBeNull()
    finishNotification(
      core,
      lookup.attemptId,
      { status: "delivered" },
      retry,
      106,
    )
    const correctionSend = claimNotification(core, 106)?.request
    if (!correctionSend) throw new Error("Missing follow-up")
    expect(correctionSend.destination).toBe(send.destination)
    finishNotification(
      core,
      correctionSend.attemptId,
      { status: "unknown" },
      retry,
      107,
    )
    const secondLookup = claimNotification(core, 107)?.request
    if (!secondLookup) throw new Error("Missing follow-up lookup")
    finishNotification(
      core,
      secondLookup.attemptId,
      { status: "unknown" },
      retry,
      108,
    )
    expect(claimNotification(core, 5000)).toBeNull()
    expect(
      core.db
        .select()
        .from(actions)
        .all()
        .map((a) => [a.kind, a.status, a.nextAttemptAt]),
    ).toEqual([
      ["notify", "done", null],
      ["correction", "unknown", null],
    ])
  } finally {
    core.close()
  }
})

test.each(["permanent", "unknown"] as const)(
  "once-only delivery recovers after a delivery marked %s without replaying an old send",
  (status) => {
    using core = openCoreDatabase(":memory:")
    const config = alertConfig()
    const { result, correction } = monitorReplayFixture()
    const receive = (sequence: number, observedAt: number) =>
      handleResult(
        core,
        config,
        { ...result, id: String(sequence), sequence, observedAt },
        observedAt,
      )
    receive(1, 100)
    const first = claimNotification(core, 100)?.request
    if (!first) throw new Error("Missing initial alert")
    finishNotification(core, first.attemptId, { status }, retry, 101)
    if (status === "unknown") {
      const lookup = claimNotification(core, 101)?.request
      if (lookup?.operation !== "reconcile") throw new Error("Missing lookup")
      finishNotification(core, lookup.attemptId, { status }, retry, 101)
    }
    receive(2, 30_100)
    expect(claimNotification(core, 30_100)).toBeNull()
    receive(3, 30_101)
    const fresh = claimNotification(core, 30_101)?.request
    if (!fresh) throw new Error("Missing fresh alert")
    expect(fresh.notice).toMatchObject({ resultId: "3", isRepeated: false })
    expect(fresh.deliveryId).not.toBe(first.deliveryId)
    finishNotification(
      core,
      fresh.attemptId,
      { status: "delivered" },
      retry,
      30_102,
    )
    receive(4, 70_000)
    expect(claimNotification(core, 70_000)).toBeNull()
    handleResult(
      core,
      config,
      { ...correction, sequence: 5, orphanedResultId: "1" },
      70_001,
    )
    const followUp = claimNotification(core, 70_001)
    if (status === "unknown")
      expect(followUp?.request.notice).toMatchObject({
        kind: "correction",
        originalDeliveryId: first.deliveryId,
      })
    else expect(followUp).toBeNull()
  },
)

test("reconciliation preserves the send budget, provider delay and delivery ID", () => {
  const core = openCoreDatabase(":memory:")
  const config = alertConfig()
  try {
    handleResult(core, config, monitorReplayFixture().result, 100)
    const first = claimNotification(core, 100)?.request
    if (!first) throw new Error("Missing alert")
    finishNotification(core, first.attemptId, { status: "unknown" }, retry, 100)
    const lookup = claimNotification(core, 100)?.request
    if (lookup?.operation !== "reconcile") throw new Error("Missing lookup")
    finishNotification(
      core,
      lookup.attemptId,
      { status: "retryable", retryAfterMs: 600 },
      retry,
      101,
    )
    expect(claimNotification(core, 700)).toBeNull()
    const next = claimNotification(core, 701)?.request
    if (next?.operation !== "send") throw new Error("Missing retry")
    expect(next.deliveryId).toBe(first.deliveryId)
    expect(next.attemptId).not.toBe(first.attemptId)
    finishNotification(
      core,
      next.attemptId,
      { status: "retryable", retryAfterMs: 60_000 },
      retry,
      702,
    )
    expect(core.db.select().from(actions).get()).toMatchObject({
      status: "failed",
      nextAttemptAt: null,
    })
    // A new observation must respect the provider's wait even after retries run out.
    const { result } = monitorReplayFixture()
    const observe = (observedAt: number) => {
      handleResult(
        core,
        config,
        { ...result, id: String(observedAt), sequence: observedAt, observedAt },
        observedAt,
      )
      return claimNotification(core, observedAt)?.request
    }
    expect(observe(60_701)).toBeUndefined()
    expect(observe(60_702)?.notice).toMatchObject({ resultId: "60702" })
  } finally {
    core.close()
  }
})

test("upgrading an interrupted send preserves reconciliation and the original route for its correction", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fellow-notify-reopen-"))
  dirs.push(dir)
  const path = join(dir, "agent.sqlite")
  const config = alertConfig()
  const runner = notifier(`import {appendFileSync} from "node:fs"
    const request=Bun.argv.slice(2)
    appendFileSync("requests.ndjson",JSON.stringify(request)+"\\n")
    console.log(JSON.stringify({status:"delivered",receipt:{messageId:"local-accepted"}}))`)
  const other = notifier(`import {writeFileSync} from "node:fs"
    const request=Bun.argv.slice(2)
    writeFileSync("request.json",JSON.stringify(request))
    console.log(JSON.stringify({status:"delivered",receipt:{messageId:"other-account"}}))`)
  other.id = "other"
  config.chatProviders = [runner, other]
  const { result, correction } = monitorReplayFixture()
  const previousMigrations = join(dir, "previous-migrations")
  cpSync(
    fileURLToPath(new URL("../../drizzle/core", import.meta.url)),
    previousMigrations,
    { recursive: true },
  )
  const journalPath = join(previousMigrations, "meta", "_journal.json")
  const journal = await Bun.file(journalPath).json()
  journal.entries = journal.entries.filter(
    ({ idx }: { idx: number }) => idx < 6,
  )
  await Bun.write(journalPath, JSON.stringify(journal))
  let core = openDatabase(path, previousMigrations, () => {})
  const stop = new AbortController()
  let worker: Promise<void> | undefined
  try {
    handleResult(core, config, result, 1)
    const original = claimNotification(core, 1)?.request
    if (!original) throw new Error("Missing initial claim")
    core.native.exec(`
      UPDATE actions SET intent = json_set(intent, '$.version', 1);
      UPDATE attempts SET request = json_set(request, '$.version', 1);
    `)
    core.close()
    core = openCoreDatabase(path)
    handleResult(core, config, correction, 2)
    config.notifications = [
      { id: "ops", providerId: other.id, destination: "another-room", retry },
    ]
    const dispatcher = new NotificationDispatcher(core, config)
    worker = dispatcher.run(stop.signal)
    const until = AbortSignal.timeout(3000)
    const done = () =>
      core.db
        .select()
        .from(actions)
        .all()
        .filter((a) => a.status === "done").length
    while (done() !== 2) {
      until.throwIfAborted()
      await Bun.sleep(5)
    }
    const requests = (
      await Bun.file(join(runner.command.cwd, "requests.ndjson")).text()
    )
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[])
    expect(requests).toEqual([
      ["reconcile", original.destination, original.deliveryId],
      [
        "send",
        original.destination,
        expect.any(String),
        expect.stringContaining("Fork correction"),
      ],
    ])
    expect(requests[1]?.[3]).toContain(
      `Original delivery ${original.deliveryId}`,
    )
    // Wake the sleeping worker for a new committed result.
    handleResult(
      core,
      config,
      { ...result, sequence: 3, block: correction.block, id: "new" },
      3,
    )
    dispatcher.notify()
    while (done() !== 3) {
      until.throwIfAborted()
      await Bun.sleep(5)
    }
    expect(
      await Bun.file(join(other.command.cwd, "request.json")).json(),
    ).toEqual([
      "send",
      "another-room",
      expect.any(String),
      expect.stringContaining("Result new"),
    ])
  } finally {
    stop.abort()
    await worker
    core.close()
  }
})

test("a crash during a reconciliation leaves the send for review without another invocation", () => {
  const core = openCoreDatabase(":memory:")
  try {
    handleResult(core, alertConfig(), monitorReplayFixture().result, 1)
    const send = claimNotification(core, 1)?.request
    if (!send) throw new Error("Missing send")
    expect(recoverNotifications(core, 2)).toBe(1)
    const reconcile = claimNotification(core, 2)?.request
    expect(reconcile?.operation).toBe("reconcile")
    expect(recoverNotifications(core, 3)).toBe(1)
    expect(claimNotification(core, 4)).toBeNull()
    expect(recoverNotifications(core, 5)).toBe(0)
    expect(
      core.db
        .select({ status: attempts.status, receipt: attempts.receipt })
        .from(attempts)
        .all(),
    ).toEqual([
      { status: "unknown", receipt: null },
      { status: "unknown", receipt: null },
    ])
  } finally {
    core.close()
  }
})

test("worker wakes for a persisted retry deadline without a new block", async () => {
  const config = alertConfig()
  const route = notifier(`import {existsSync,writeFileSync} from "node:fs"
    const first=!existsSync("tried")
    writeFileSync("tried","yes")
    console.log(JSON.stringify(first?{status:"retryable",retryAfterMs:60}:{status:"delivered"}))`)
  config.chatProviders = [route]
  const core = openCoreDatabase(":memory:")
  const stop = new AbortController()
  handleResult(core, config, monitorReplayFixture().result)
  const worker = new NotificationDispatcher(core, config).run(stop.signal)
  try {
    const until = AbortSignal.timeout(3000)
    while (core.db.select().from(actions).get()?.status !== "done") {
      until.throwIfAborted()
      await Bun.sleep(10)
    }
    const runs = core.db.select().from(attempts).all()
    expect(runs.map((r) => r.status)).toEqual(["retryable", "delivered"])
    const [first, second] = runs
    if (!first?.finishedAt || !second)
      throw new Error("Missing attempt timings")
    expect(second.startedAt - first.finishedAt).toBeGreaterThanOrEqual(60)
  } finally {
    stop.abort()
    await worker
    core.close()
  }
})

test.each(["slack", "telegram"] as const)(
  "bundled %s notifier sends one bounded message and reports provider outcomes",
  async (platform) => {
    let response: "ok" | "rate" | "denied" | "ambiguous" = "ok"
    let requests = 0
    const posts: Record<string, unknown>[] = []
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        requests++
        const path = new URL(request.url).pathname
        if (!path.endsWith("chat.postMessage") && !path.endsWith("sendMessage"))
          return new Response(null, { status: 404 })
        const data = request.headers
          .get("content-type")
          ?.includes("application/json")
          ? ((await request.json()) as Record<string, unknown>)
          : Object.fromEntries(new URLSearchParams(await request.text()))
        posts.push(data)
        if (response === "rate")
          return Response.json(
            { ok: false, error_code: 429, parameters: { retry_after: 3 } },
            { status: 429, headers: { "retry-after": "3" } },
          )
        if (response === "denied")
          return platform === "slack"
            ? Response.json({ ok: false, error: "channel_not_found" })
            : Response.json(
                { ok: false, error_code: 403, description: "Forbidden" },
                { status: 403 },
              )
        if (response === "ambiguous")
          return new Response("temporary upstream failure", { status: 503 })
        return Response.json(
          platform === "slack"
            ? { ok: true, ts: "55.1" }
            : {
                ok: true,
                result: {
                  message_id: 9,
                  date: 1,
                  chat: { id: -123, type: "supergroup" },
                  text: data.text,
                },
              },
        )
      },
    })
    const destination = platform === "slack" ? "slack:C123" : "telegram:-123:41"
    const base = server.url.origin
    const env: Record<string, string> =
      platform === "slack"
        ? { SLACK_API_URL: `${base}/`, SLACK_BOT_TOKEN: "fixture" }
        : { TELEGRAM_API_BASE_URL: base, TELEGRAM_BOT_TOKEN: "123:fixture" }
    const alert = {
      ...send,
      destination,
      notice: {
        ...send.notice,
        message: `<!channel> @everyone **literal** ${"word ".repeat(1200)}`,
      },
    }
    const run = (request: NotificationInput) =>
      runBundledNotification(
        { cwd: tmpdir(), env },
        request,
        true,
        AbortSignal.timeout(4000),
      )
    try {
      expect(await run(alert)).toMatchObject({
        status: "delivered",
        receipt: { messageId: expect.any(String) },
      })
      const text = String(posts[0]?.text)
      expect(text).toContain(send.notice.block.hash)
      expect(text).toContain("Delivery delivery")
      expect(text).toContain("Branch provisional")
      expect(text).not.toContain("@everyone")
      expect(text.length).toBeLessThan(4000)
      if (platform === "slack") {
        expect(text).toContain("&lt;!channel&gt;")
        expect(String(posts[0]?.mrkdwn)).toBe("false")
        const blocks = posts[0]?.blocks
        expect(
          typeof blocks === "string" ? JSON.parse(blocks) : blocks,
        ).toMatchObject([
          { type: "section" },
          {
            type: "actions",
            elements: [
              {
                action_id: "a",
                value: alert.deliveryId,
              },
            ],
          },
        ])
      } else {
        expect(posts[0]?.parse_mode).toBeUndefined()
        expect(text).toContain("**literal**")
        expect(posts[0]?.reply_markup).toMatchObject({
          inline_keyboard: [[{ text: "Acknowledge known issue" }]],
        })
        expect(Number(posts[0]?.message_thread_id)).toBe(41)
        expect(
          await run({
            ...alert,
            destination: "telegram:-123:9007199254740993",
          }),
        ).toEqual({ status: "permanent" })
      }
      expect(
        await run({
          ...alert,
          deliveryId: "correction",
          attemptId: "correct-1",
          notice: {
            kind: "correction",
            originalDeliveryId: alert.deliveryId,
            resultId: alert.notice.resultId,
            block: alert.notice.block,
            replacement: { number: 13, hash: `0x${"cd".repeat(32)}` },
          },
        }),
      ).toMatchObject({ status: "delivered" })
      expect(posts[1]?.text).toContain("Original delivery delivery")
      expect(posts[1]?.text).toContain("Replacement #13")
      expect(posts[1]?.blocks).toBeUndefined()
      expect(posts[1]?.reply_markup).toBeUndefined()
      expect(await run(reconcileRequest(alert, "lookup"))).toEqual({
        status: "unknown",
      })
      expect(await run({ destination, text: "Log batch" })).toMatchObject({
        status: "delivered",
      })
      expect(posts[2]?.text).toBe("Log batch")
      expect(posts[2]?.blocks).toBeUndefined()
      expect(posts[2]?.reply_markup).toBeUndefined()
      response = "rate"
      expect(await run(alert)).toEqual({
        status: "retryable",
        retryAfterMs: 3000,
      })
      response = "denied"
      expect(await run(alert)).toEqual({ status: "permanent" })
      response = "ambiguous"
      expect(await run(alert)).toEqual({ status: "unknown" })
      expect(posts).toHaveLength(6)
      expect(requests).toBe(posts.length)
    } finally {
      await server.stop(true)
    }
  },
  20000,
)

test("Matrix routes sharing a device retry before posting, and a killed owner releases its private store", async () => {
  const root = mkdtempSync(join(tmpdir(), "fellow-matrix-"))
  dirs.push(root)
  const stateDirectory = join(root, "matrix")
  let whoami = 0
  let otherRequests = 0
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      if (new URL(req.url).pathname.endsWith("/account/whoami")) {
        whoami++
        return Response.json({ user_id: "@bot:local", device_id: "D" })
      }
      otherRequests++
      return Response.json({ errcode: "M_FORBIDDEN" }, { status: 403 })
    },
  })
  const base = server.url.origin
  const moduleUrl = new URL("../../src/notifications/state.ts", import.meta.url)
    .href
  const childScript = `import { MatrixState } from ${JSON.stringify(moduleUrl)}
    const state = new MatrixState(process.argv[1], process.argv[2], "@bot:local", "D")
    if(process.argv[3] === "read") {
      console.log(JSON.stringify(await state.get("checkpoint")))
    } else {
      await state.set("checkpoint",{sync:"since-41"})
      console.log("holding")
      await Bun.stdin.text()
    }`
  const start = (mode: string) =>
    Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        childScript,
        stateDirectory,
        base,
        mode,
      ],
      {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        timeout: 10000,
      },
    )
  const holder = start("hold")
  const tokenEnv = "AGENT_FELLOW_FIXTURE_LOCKED_MATRIX_TOKEN"
  const previousToken = process.env[tokenEnv]
  try {
    const first = await holder.stdout.getReader().read()
    expect(new TextDecoder().decode(first.value).trim()).toBe("holding")
    const destination = "matrix:!first:local"
    const env = {
      MATRIX_STATE_DIR: stateDirectory,
      MATRIX_ACCESS_TOKEN: "fixture",
      MATRIX_BASE_URL: base,
    }
    for (const room of [destination, "matrix:!second:local"]) {
      expect(
        await runBundledNotification(
          { cwd: tmpdir(), env },
          { ...send, destination: room },
          false,
          AbortSignal.timeout(4000),
        ),
      ).toEqual({
        status: "retryable",
      })
    }
    process.env[tokenEnv] = "fixture"
    const config = validateConfig(
      {
        ...polkadotMonitoringConfig({
          chat: { kind: "matrix", baseUrl: `${base}/`, tokenEnv, destination },
        }),
        dataDirectory: root,
      },
      root,
    )
    await expect(
      testChatRoute(config, "ops"),
    ).rejects.toThrowErrorMatchingInlineSnapshot(
      `"The Matrix device is in use. Stop agent-fellow and run the test in a one-off Compose container."`,
    )
    expect(whoami).toBe(3)
    expect(otherRequests).toBe(0)
    holder.kill("SIGKILL")
    await holder.exited
    const next = start("read")
    expect(await next.exited).toBe(0)
    expect(await new Response(next.stdout).json()).toEqual({ sync: "since-41" })
  } finally {
    if (previousToken === undefined) delete process.env[tokenEnv]
    else process.env[tokenEnv] = previousToken
    holder.kill()
    await holder.exited
    await server.stop(true)
  }
}, 15000)

test.each([undefined, 100])(
  "route rebind gives a new provider independent alert history (interval %s)",
  (interval) => {
    const core = openCoreDatabase(":memory:")
    const config = alertConfig(interval)
    const { result } = monitorReplayFixture()
    const [route] = config.notifications
    const [provider] = config.chatProviders
    if (!route || !provider) throw new Error("Missing route fixture")
    try {
      handleResult(core, config, result, result.observedAt)
      const original = claimNotification(core, result.observedAt)
      if (!original) throw new Error("Missing original delivery")
      if (interval === undefined) {
        finishNotification(
          core,
          original.request.attemptId,
          { status: "delivered", receipt: { messageId: "original" } },
          undefined,
          result.observedAt,
        )
      }
      config.chatProviders.push({ ...provider, id: "replacement" })
      route.providerId = "replacement"
      expect(handleResult(core, config, result, result.observedAt)).toBe(false)
      handleResult(
        core,
        config,
        { ...result, sequence: result.sequence + 1, id: "new-evidence" },
        result.observedAt,
      )
      expect(claimNotification(core, result.observedAt)).toMatchObject({
        providerId: "replacement",
        request: {
          destination: original.request.destination,
          notice: { resultId: "new-evidence", isRepeated: false },
        },
      })
    } finally {
      core.close()
    }
  },
)
