import { expect, test } from "bun:test"
import { createHmac } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import {
  evaluateIssuance,
  totalIssuance,
} from "../../checks/shared/total-issuance.ts"
import { validateConfig } from "../../src/config.ts"
import {
  claimNotification,
  finishNotification,
} from "../../src/core/actions.ts"
import {
  type MonitorActivity,
  renderAgentStatus,
} from "../../src/core/agent-status.ts"
import {
  applyAcknowledgment,
  isAcknowledged,
  parseChatCommand,
} from "../../src/core/chat-commands.ts"
import { KnownIssueReporter } from "../../src/core/known-issues.ts"
import { MonitorReadiness, type ResultFrame } from "../../src/core/protocol.ts"
import { handleResult } from "../../src/core/rules.ts"
import {
  type IdleChecks,
  runScheduledChecks,
} from "../../src/core/scheduled-checks.ts"
import { openCoreDatabase } from "../../src/db/core-repository.ts"
import {
  actions,
  chatCommands,
  observations,
} from "../../src/db/core-schema.ts"
import { assertionOutcome } from "../../src/invariants/expect.ts"
import { findingFingerprint } from "../../src/invariants/finding-fingerprint.ts"
import { createLogger } from "../../src/logger.ts"
import { deliverBotMessage } from "../../src/notifications/chat.ts"
import {
  createCommandHandler,
  hasCommands,
} from "../../src/notifications/commands.ts"
import { MatrixCommands } from "../../src/notifications/matrix-commands.ts"
import { ackActionId } from "../../src/notifications/message.ts"
import { telegramWebhook } from "../../src/notifications/telegram.ts"
import { slackWebhook } from "../../src/notifications/webhook.ts"
import type { Hex } from "../../src/types.ts"
import { RpcFixture } from "../chain/rpc-fixture.ts"
import {
  monitorReplayFixture,
  otherGenesis,
} from "../fixtures/monitor-replay.ts"
import { loopback } from "../fixtures/service-rpc.ts"

const { result, correction } = monitorReplayFixture()
const issue = {
  id: "issuance-gap",
  genesis: result.genesis,
  checkId: result.checkId,
  revision: result.revision,
  status: "error",
} as const
const slack = {
  id: "ops",
  kind: "slack" as const,
  botTokenEnv: "TEST_CHAT_BOT_TOKEN",
  commands: {
    signingSecretEnv: "TEST_CHAT_SIGNING_SECRET",
    teamId: "T10",
    ownerUserIds: ["U10"],
    channelIds: ["C10"],
  },
}
const violation = {
  kind: "evaluated",
  status: "error",
  message: "Issuance changed",
} as const

function chatEnvironment(values: Record<string, string>) {
  const previous = Object.keys(values).map(
    (key) => [key, process.env[key]] as const,
  )
  Object.assign(process.env, values)
  return {
    [Symbol.dispose]() {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    },
  }
}

function fixtureConfig(provider: unknown = slack, destination = "slack:C10") {
  return validateConfig(
    {
      chatProviders: [provider],
      chatWebhook: { port: 8080 },
      notifications: [{ id: "ops", providerId: "ops", destination }],
      knownIssues: [issue],
      chains: [
        {
          genesis: result.genesis,
          label: "Fixture",
          rpc: "ws://fixture",
          monitor: {
            invariants: [
              { module: "./unused.ts", checks: [{ id: result.checkId }] },
            ],
          },
        },
      ],
      rules: [
        {
          id: "alert",
          checkId: result.checkId,
          sourceGenesis: result.genesis,
          status: "error",
          actions: [{ kind: "notify", notificationId: "ops" }],
        },
      ],
    },
    ".",
  )
}

function fixtureCommands(
  core: ReturnType<typeof openCoreDatabase>,
  config: ReturnType<typeof fixtureConfig>,
  monitors: ReadonlyMap<Hex, MonitorActivity> = new Map(),
) {
  return createCommandHandler(core, config, {
    signal: new AbortController().signal,
    minuteMs: 25,
    idleChecks: new Map(),
    agentStatus: () => renderAgentStatus(core, config, monitors, new Set()),
  })
}

test("only an owner in the allowed conversation can request a Compose update", async () => {
  using core = openCoreDatabase(":memory:")
  const config = { ...fixtureConfig(), dryRun: false }
  const provider = config.chatProviders[0]
  if (!provider || !hasCommands(provider))
    throw new Error("Missing command provider")
  const requests: unknown[] = []
  const options = {
    signal: new AbortController().signal,
    agentStatus: () => "Running",
    idleChecks: new Map(),
  }
  const execute = createCommandHandler(core, config, {
    ...options,
    async requestUpdate(request) {
      requests.push(request)
      return "Update requested"
    },
  })
  const owner = {
    eventId: "update-1",
    ownerUserId: "U10",
    destination: "slack:C10",
    command: parseChatCommand("update"),
  }
  const ignore = () => {}
  expect(parseChatCommand("update other")).toBeUndefined()
  expect(
    execute(provider, { ...owner, ownerUserId: "U11" }, ignore),
  ).toBeUndefined()
  expect(
    execute(provider, { ...owner, destination: "slack:C11" }, ignore),
  ).toBeUndefined()
  const withoutUpdater = createCommandHandler(core, config, options)
  expect(withoutUpdater(provider, owner, ignore)).toBe(
    "Chat updates are available in the Compose deployment.",
  )
  expect(await execute(provider, owner, ignore)).toBe("Update requested")
  expect(await execute(provider, owner, ignore)).toBeUndefined()
  expect(requests).toEqual([
    {
      providerId: "ops",
      eventId: "update-1",
      ownerUserId: "U10",
      destination: "slack:C10",
    },
  ])
})

test("a known finding survives restart and fork, ends on a surviving pass, and leaves evidence visible", () => {
  const dir = mkdtempSync(join(tmpdir(), "fellow-chat-"))
  const path = join(dir, "agent.sqlite")
  const config = fixtureConfig()
  let core = openCoreDatabase(path)
  const owner = {
    providerId: "ops",
    eventId: "slash:fixture",
    ownerUserId: "U10",
    destination: "slack:C10",
  }
  const ack = { kind: "ack", issueId: issue.id } as const
  const observe = (
    id: string,
    sequence: number,
    outcome: ResultFrame["outcome"] = violation,
    revision = result.revision,
  ) =>
    handleResult(
      core,
      config,
      {
        ...result,
        id,
        sequence,
        revision,
        block: { hash: result.block.hash, number: sequence },
        outcome,
      },
      42,
    )
  const fork = (orphanedResultId: string, sequence: number) =>
    handleResult(
      core,
      config,
      {
        ...correction,
        id: `fork-${sequence}`,
        orphanedResultId,
        sequence,
      },
      43,
    )
  const countAlerts = () => core.db.select().from(actions).all().length
  const accounted = 10_000_000_000_000n
  const issuanceOutcome = (reported: bigint) =>
    assertionOutcome(
      totalIssuance.level,
      evaluateIssuance(reported, accounted, accounted / 2n),
    )
  try {
    const reply = applyAcknowledgment(core, config, owner, ack)
    expect(reply).toContain("Acknowledgment recorded")
    core.close()
    core = openCoreDatabase(path)
    observe("shortfall", 1, issuanceOutcome(0n))
    observe("unsupported", 2, { kind: "unsupported", reason: "fixture" })
    observe("deferred", 3, {
      kind: "deferred",
      reason: "fixture",
      migrationId: "test",
    })
    fork("shortfall", 4)
    observe("replacement", 5, issuanceOutcome(2n * accounted))
    expect(countAlerts()).toBe(0)
    expect(core.db.select().from(observations).all()).toHaveLength(5)
    expect(isAcknowledged(core, issue)).toBe(true)
    const run = fixtureCommands(core, config)
    const view = (text: string) =>
      run(slack, { ...owner, command: parseChatCommand(text) }, () => {})
    expect(
      [
        "incidents",
        "issues",
        `status ${issue.id}`,
        "checks 1",
        `check 1 ${issue.checkId}`,
      ]
        .map(view)
        .join("\n\n"),
    ).toMatchSnapshot("after fork")

    observe("other-revision", 6, violation, "3")
    const send = claimNotification(core, 42)?.request
    if (send?.notice.kind !== "alert")
      throw new Error("Other revision did not alert")
    expect(send.notice.resultId).toBe("other-revision")
    finishNotification(
      core,
      send.attemptId,
      { status: "delivered", receipt: { messageId: "123" } },
      undefined,
      42,
    )
    fork("other-revision", 7)
    expect(claimNotification(core, 43)?.request.notice).toMatchObject({
      kind: "correction",
      originalDeliveryId: send.deliveryId,
    })

    observe("pass", 8, { kind: "evaluated", status: "ok", message: "Healthy" })
    expect(isAcknowledged(core, issue)).toBe(false)
    fork("pass", 9)
    expect(isAcknowledged(core, issue)).toBe(true)
    observe("reverted-pass", 10, {
      ...violation,
      fingerprint: findingFingerprint([[1, "shortfall"]]),
    })
    expect(countAlerts()).toBe(2)
    observe("final-pass", 11, {
      kind: "evaluated",
      status: "ok",
      message: "Healthy again",
    })
    expect(applyAcknowledgment(core, config, owner, ack)).toBe(reply)
    expect(isAcknowledged(core, issue)).toBe(false)
    observe("recurrence", 12)
    expect(countAlerts()).toBe(3)
    expect(core.db.select().from(chatCommands).all()).toHaveLength(1)
  } finally {
    core.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("run advances an idle check once through the existing chain session", async () => {
  using core = openCoreDatabase(":memory:")
  const node = new RpcFixture()
  const server = loopback(node)
  const check = {
    id: "sample",
    intervalMs: 60_000,
    command: {
      runtime: "exec",
      entry: process.execPath,
      args: [
        "--no-env-file",
        "-e",
        'await Bun.stdin.json(); console.log(JSON.stringify({status:"ok"}))',
      ],
    },
  }
  const config = validateConfig(
    {
      chains: [
        {
          genesis: node.base.hash,
          label: "Fixture",
          rpc: `ws://127.0.0.1:${server.port}`,
          checks: [check],
        },
      ],
    },
    ".",
  )
  const chain = config.chains[0]
  if (!chain) throw new Error("Missing test chain")
  const stop = new AbortController()
  const idleChecks: IdleChecks = new Map()
  const execute = createCommandHandler(core, config, {
    signal: stop.signal,
    idleChecks,
    agentStatus: () => "",
  })
  const run = (eventId: string, ownerUserId = "U10") =>
    execute(
      slack,
      {
        eventId,
        ownerUserId,
        destination: "slack:C10",
        command: parseChatCommand(`run 1 ${check.id}`),
      },
      () => {},
    )
  const task = runScheduledChecks(core, config, chain, stop.signal, {
    idleChecks,
    notify() {},
    ready() {},
  })
  async function waitForIdle() {
    const deadline = AbortSignal.timeout(2000)
    while (!idleChecks.size) {
      deadline.throwIfAborted()
      await sleep(5)
    }
  }
  try {
    await Promise.race([task, waitForIdle()])
    expect(run("other", "U11")).toBeUndefined()
    expect(run("now")).toMatchSnapshot("requested")
    expect(run("busy")).toMatchSnapshot("already running")
    await Promise.race([task, waitForIdle()])
    expect(run("now")).toBeUndefined()
    expect(run("busy")).toBeUndefined()
    expect(idleChecks.size).toBe(1)
    expect(node.connections.size).toBe(1)
    expect(
      core.db
        .select()
        .from(observations)
        .all()
        .map(({ payload }) => payload.kind === "result" && payload.outcome),
    ).toMatchSnapshot("observations")
  } finally {
    stop.abort()
    await Promise.allSettled([task])
    await server.stop(true)
  }
  expect(idleChecks.size).toBe(0)
})

test("a watch follows fresh status until expiry or cancellation without replaying a start", async () => {
  using core = openCoreDatabase(":memory:")
  const stop = new AbortController()
  const updates: string[] = []
  let status = "starting"
  const execute = createCommandHandler(core, fixtureConfig(), {
    signal: stop.signal,
    idleChecks: new Map(),
    agentStatus: () => status,
    minuteMs: 10,
  })
  const provider = {
    ...slack,
    commands: { ...slack.commands, channelIds: ["C10", "C11"] },
  }
  const send = (
    text: string,
    eventId: string,
    { channel = "C10", ownerUserId = "U10", providerId = provider.id } = {},
  ) =>
    execute(
      { ...provider, id: providerId },
      {
        destination: `slack:${channel}`,
        ownerUserId,
        eventId,
        command: parseChatCommand(text),
      },
      (text) => updates.push(text),
    )
  try {
    expect(send("watch 1", "bad", { ownerUserId: "U11" })).toBeUndefined()
    expect(send("watch 61", "invalid")).toBe(send("help", "help"))
    expect(send("watch 1", "first")).toMatchSnapshot("start")
    status = "ready"
    const inactive = send("unwatch", "other", { channel: "C11" })
    expect(inactive).toMatchSnapshot("other channel")
    expect(send("unwatch", "other", { providerId: "other" })).toBe(inactive)
    await sleep(40)
    expect(updates[0]).toMatchSnapshot("expiry")
    send("watch", "second")
    expect(send("unwatch", "stop")).toMatchSnapshot("cancel")
    expect(send("watch", "second")).toBeUndefined()
    await sleep(30)
    expect(updates).toHaveLength(1)
    send("watch", "third")
    stop.abort()
    await sleep(30)
    expect(updates).toHaveLength(1)
  } finally {
    stop.abort()
  }
})

test("configured suppression keeps a specific finding quiet and preserves alert corrections", () => {
  const fingerprint = findingFingerprint([[1, "shortfall"]])
  const reviewed: ResultFrame = {
    ...result,
    outcome: { ...violation, fingerprint },
  }
  const knownIssues = [{ ...issue, fingerprint }]
  for (const previous of ["none", "pending", "unknown", "delivered"]) {
    using core = openCoreDatabase(":memory:")
    const config = fixtureConfig()
    if (previous !== "none")
      handleResult(core, config, reviewed, reviewed.observedAt)
    if (previous === "delivered" || previous === "unknown") {
      const sent = claimNotification(core, reviewed.observedAt)?.request
      if (!sent) throw new Error("Missing prior unsuppressed send")
      finishNotification(
        core,
        sent.attemptId,
        previous === "unknown"
          ? { status: "unknown" }
          : { status: "delivered" },
        undefined,
        reviewed.observedAt,
      )
    }
    config.knownIssues = knownIssues
    handleResult(core, config, reviewed, reviewed.observedAt)
    expect(handleResult(core, config, reviewed, reviewed.observedAt)).toBe(
      false,
    )
    expect(core.db.select().from(observations).all()).toHaveLength(1)

    const claim = () =>
      claimNotification(core, reviewed.observedAt, { knownIssues })?.request
    if (previous === "unknown") {
      const lookup = claim()
      if (!lookup) throw new Error("Missing reconciliation for uncertain send")
      expect(lookup.operation).toBe("reconcile")
      finishNotification(
        core,
        lookup.attemptId,
        { status: "retryable" },
        config.notifications[0]?.retry,
        0,
      )
    }
    expect(claim()).toBeUndefined()

    const changed: ResultFrame = {
      ...reviewed,
      id: "different-finding",
      block: correction.block,
      sequence: correction.sequence,
      outcome: {
        ...violation,
        fingerprint: findingFingerprint([[2, "shortfall"]]),
      },
    }
    handleResult(core, config, changed, reviewed.observedAt)
    handleResult(
      core,
      config,
      { ...correction, sequence: changed.sequence + 1 },
      reviewed.observedAt,
    )
    if (previous === "delivered")
      expect(claim()?.notice.kind).toBe("correction")
    expect(claim()?.notice).toMatchObject({
      kind: "alert",
      resultId: changed.id,
    })
  }
})

test("known findings report only on fresh matches at the hourly interval", () => {
  const fingerprint = findingFingerprint([[1, "shortfall"]])
  const reviewed: ResultFrame = {
    ...result,
    outcome: { ...violation, fingerprint },
  }
  const config = {
    knownIssues: [{ ...issue, fingerprint }],
    freshnessMs: 30_000,
  }
  const logged: string[] = []
  let elapsed = 0
  const reporter = new KnownIssueReporter(
    config,
    createLogger({
      write(line) {
        logged.push(line)
      },
    }),
    () => elapsed,
  )
  const nextHour = reviewed.observedAt + 3_600_000
  reporter.report(reviewed, reviewed.observedAt)
  elapsed = 3_599_999
  reporter.report({ ...reviewed, observedAt: nextHour - 1 }, nextHour - 1)
  elapsed++
  reporter.report(reviewed, nextHour)
  reporter.report(
    { ...reviewed, observedAt: nextHour, outcome: violation },
    nextHour,
  )
  expect(logged).toHaveLength(1)
  // A wall-clock adjustment must not extend the hourly cooldown.
  const latest = { ...reviewed, id: "next-hour", observedAt: 1000 }
  reporter.report(latest, latest.observedAt)
  expect(logged).toHaveLength(2)
  expect(JSON.parse(logged[1] ?? "{}")).toMatchObject({
    msg: "Known issue persists",
    issueId: issue.id,
    resultId: latest.id,
    block: latest.block,
  })
  // Revisiting the same fresh observation does not constitute a new match.
  elapsed += 3_600_000
  reporter.report(latest, latest.observedAt)
  expect(logged).toHaveLength(2)
})

test("Telegram commands and inline acknowledgment share the scoped owner contract", async () => {
  const destination = "telegram:-123:41"
  const secret = "fixture_telegram_secret"
  const config = fixtureConfig(
    {
      id: "ops",
      kind: "telegram",
      botTokenEnv: "TEST_CHAT_BOT_TOKEN",
      commands: {
        signingSecretEnv: "TEST_CHAT_SIGNING_SECRET",
        channelIds: ["-123:41", "-123:42"],
        ownerUserIds: ["10"],
      },
    },
    destination,
  )
  const provider = config.chatProviders[0]
  if (provider?.kind !== "telegram" || !hasCommands(provider))
    throw new Error("Missing Telegram commands")
  const chat = { id: -123, type: "supergroup", is_forum: true }
  const bot = {
    id: 99,
    is_bot: true,
    first_name: "Bot",
    username: "fixture_bot",
  }
  const user = { id: 10, is_bot: false, first_name: "Owner" }
  const release = Promise.withResolvers<void>()
  let stalled = false
  const posts: Array<{
    text: string
    message_thread_id?: number
    reply_markup?: {
      inline_keyboard: [{ callback_data?: string }[]]
    }
  }> = []
  const api = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname
      if (path.endsWith("/getMe"))
        return Response.json({ ok: true, result: bot })
      if (path.endsWith("/answerCallbackQuery")) {
        if (stalled) await release.promise
        return Response.json({ ok: true, result: true })
      }
      if (!path.endsWith("/sendMessage"))
        return new Response(null, { status: 404 })
      const data = (await request.json()) as (typeof posts)[number]
      posts.push(data)
      return Response.json({
        ok: true,
        result: {
          message_id: 5,
          date: 1,
          chat,
          from: bot,
          is_topic_message: true,
          message_thread_id: data.message_thread_id,
          text: data.text,
        },
      })
    },
  })
  const env = {
    TELEGRAM_API_BASE_URL: api.url.origin,
    TEST_CHAT_BOT_TOKEN: "123:fixture_bot",
    TEST_CHAT_SIGNING_SECRET: secret,
  }
  using _environment = chatEnvironment(env)
  using core = openCoreDatabase(":memory:")
  const webhook = telegramWebhook(provider, fixtureCommands(core, config))
  const deliver = (update: unknown, token = secret) =>
    webhook.fetch(
      new Request("http://localhost/chat/ops", {
        method: "POST",
        headers: { "x-telegram-bot-api-secret-token": token },
        body: JSON.stringify(update),
      }),
    )
  const incoming = {
    message_id: 7,
    date: 1,
    from: user,
    chat,
    is_topic_message: true,
    message_thread_id: 41,
  }
  const slash = {
    update_id: 11,
    message: {
      ...incoming,
      text: `/fellow status ${issue.id}`,
      entities: [{ type: "bot_command", offset: 0, length: 7 }],
    },
  }
  try {
    await webhook.initialize()
    handleResult(core, config, { ...result, outcome: violation })
    const alert = core.db.select().from(actions).get()
    if (!alert) throw new Error("Alert missing")
    expect(
      await deliverBotMessage(
        destination,
        "Known issue",
        env.TEST_CHAT_BOT_TOKEN,
        alert.id,
      ),
    ).toMatchObject({ status: "delivered" })
    const data = posts[0]?.reply_markup?.inline_keyboard[0]?.[0]?.callback_data
    if (!data) throw new Error("Missing Telegram acknowledgment button")
    expect(Buffer.byteLength(data)).toBeLessThanOrEqual(64)
    expect((await deliver(slash, "wrong-secret")).status).toBe(401)
    expect((await deliver(slash)).ok).toBe(true)
    expect(
      (
        await deliver({
          update_id: 14,
          message: { ...slash.message, message_id: 9, text: "/fellow status" },
        })
      ).ok,
    ).toBe(true)
    expect(
      (
        await deliver({
          update_id: 12,
          message: {
            ...incoming,
            message_id: 8,
            text: `@fixture_bot status ${issue.id}`,
            entities: [{ type: "mention", offset: 0, length: 12 }],
          },
        })
      ).ok,
    ).toBe(true)
    const click = (thread: number, from = user) => ({
      update_id: 13,
      callback_query: {
        id: `click-${thread}-${from.id}`,
        from,
        data,
        chat_instance: "fixture",
        message: {
          ...incoming,
          from: bot,
          message_id: 5,
          message_thread_id: thread,
          text: "Known issue",
        },
      },
    })
    expect((await deliver(click(42))).ok).toBe(true)
    expect((await deliver(click(41, { ...user, id: 11 }))).ok).toBe(true)
    expect(isAcknowledged(core, issue)).toBe(false)
    expect(core.db.select().from(chatCommands).all()).toMatchObject([
      { eventId: "button:click-42-10", issueScope: null },
    ])
    core.native.exec(
      "CREATE TEMP TRIGGER fail_chat_commit BEFORE INSERT ON chat_commands BEGIN SELECT RAISE(ABORT, 'fixture'); END",
    )
    expect((await deliver(click(41))).status).toBe(500)
    core.native.exec("DROP TRIGGER fail_chat_commit")
    expect((await deliver(click(41))).ok).toBe(true)
    expect((await deliver(click(41))).ok).toBe(true)
    expect(isAcknowledged(core, issue)).toBe(true)
    expect(core.db.select().from(chatCommands).all()).toHaveLength(2)
    const watch = {
      update_id: 15,
      message: { ...slash.message, message_id: 10, text: "/fellow watch 1" },
    }
    expect((await deliver(watch)).ok).toBe(true)
    expect((await deliver(watch)).ok).toBe(true)
    stalled = true
    const response = await Promise.race([
      deliver(click(41)),
      sleep(3500, undefined, { ref: false }),
    ])
    expect(response?.status).toBe(200)
    await webhook.close()
    expect(
      posts.filter((post) => post.text.includes("Latest check result")),
    ).toHaveLength(2)
    const statusReplies = posts.filter((post) =>
      post.text.startsWith("Agent Fellow status"),
    )
    expect(statusReplies).toHaveLength(2)
    const [initial, update] = statusReplies
    expect(initial?.message_thread_id).toBe(incoming.message_thread_id)
    expect(initial?.text).toMatchSnapshot("agent status")
    expect(update).toMatchObject({
      message_thread_id: incoming.message_thread_id,
      text: `${initial?.text}\nWatch ended.`,
    })
    expect(posts.find((post) => post.message_thread_id === 42)?.text).toContain(
      "no longer identifies",
    )
    expect(
      posts
        .filter((post) => post.text.includes("Acknowledgment recorded"))
        .every((post) => post.message_thread_id === 41),
    ).toBe(true)
  } finally {
    release.resolve()
    await webhook.close()
    await api.stop(true)
  }
})

test("Matrix reactions acknowledge only alerts delivered to that room by that provider", () => {
  using core = openCoreDatabase(":memory:")
  const destination = "matrix:!alerts:fixture.invalid"
  const owner = {
    providerId: "ops",
    ownerUserId: "@owner:fixture.invalid",
    destination,
  }
  const config = fixtureConfig(
    {
      id: "ops",
      kind: "matrix",
      accessTokenEnv: "MATRIX_TEST_TOKEN",
      baseUrl: "http://127.0.0.1:8080",
    },
    destination,
  )
  handleResult(core, config, { ...result, outcome: violation }, 1)
  const send = claimNotification(core, 1)?.request
  if (!send) throw new Error("Missing alert")
  finishNotification(
    core,
    send.attemptId,
    {
      status: "delivered",
      receipt: { messageId: "$alert" },
    },
    undefined,
    2,
  )
  expect(
    applyAcknowledgment(
      core,
      config,
      { ...owner, eventId: "$reaction-1" },
      {
        kind: "ack-message",
        messageId: "$conversation",
      },
    ),
  ).toBeUndefined()
  const reaction = { kind: "ack-message", messageId: "$alert" } as const
  for (const identity of [
    {
      ...owner,
      destination: "matrix:!other:fixture.invalid",
      eventId: "$other-room",
    },
    { ...owner, providerId: "other", eventId: "$other-provider" },
  ]) {
    expect(
      applyAcknowledgment(core, config, identity, reaction),
    ).toBeUndefined()
  }
  expect(core.db.select().from(chatCommands).all()).toHaveLength(0)
  expect(isAcknowledged(core, issue)).toBe(false)
  const identity = { ...owner, eventId: "$reaction-2" }
  expect(applyAcknowledgment(core, config, identity, reaction)).toContain(
    "Acknowledgment recorded",
  )
  expect(applyAcknowledgment(core, config, identity, reaction)).toContain(
    "Acknowledgment recorded",
  )
  expect(core.db.select().from(chatCommands).all()).toHaveLength(1)
  expect(isAcknowledged(core, issue)).toBe(true)
})

test("Matrix reconnects after a stalled identity request and stops on rejected credentials", async () => {
  const secretEnv = "TEST_MATRIX_REJECTED_TOKEN"
  using _environment = chatEnvironment({ [secretEnv]: "fixture-token" })
  using core = openCoreDatabase(":memory:")
  let requests = 0
  const api = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch() {
      if (++requests === 1) {
        return new Response(
          new ReadableStream({
            start(body) {
              body.enqueue(Buffer.from('{"user_id":'))
            },
          }),
          { headers: { "content-type": "application/json" } },
        )
      }
      return Response.json(
        { errcode: "M_UNKNOWN_TOKEN", error: "fixture" },
        { status: 401 },
      )
    },
  })
  const destination = "matrix:!alerts:fixture.invalid"
  const owner = "@owner:fixture.invalid"
  const config = fixtureConfig(
    {
      id: "ops",
      kind: "matrix",
      accessTokenEnv: secretEnv,
      baseUrl: api.url.origin,
      commands: {
        channelIds: ["!alerts:fixture.invalid"],
        ownerUserIds: [owner],
      },
    },
    destination,
  )
  const provider = config.chatProviders[0]
  if (provider?.kind !== "matrix" || !hasCommands(provider))
    throw new Error("Missing Matrix commands")
  const commands = new MatrixCommands(
    config,
    provider,
    fixtureCommands(core, config),
  )
  const stop = new AbortController()
  const run = commands.run(stop.signal)
  try {
    handleResult(core, config, { ...result, outcome: violation }, 1)
    const request = claimNotification(core, 1)?.request
    if (!request) throw new Error("Missing alert")
    expect(
      await commands.deliver(request, true, AbortSignal.timeout(10_000)),
    ).toEqual({ status: "permanent" })
    expect(requests).toBe(2)
    expect(await commands.deliver(request, true, stop.signal)).toEqual({
      status: "permanent",
    })
    await run
  } finally {
    stop.abort()
    await run
    await api.stop(true)
  }
}, 12_000)

test("Slack SDK accepts signed slash, mention and button events for owners in the configured conversation", async () => {
  using core = openCoreDatabase(":memory:")
  const config = fixtureConfig()
  const [chain] = config.chains
  if (!chain) throw new Error("Missing fixture chain")
  config.chains.push({ ...chain, genesis: otherGenesis, label: "Second chain" })
  const provider = config.chatProviders[0]
  if (provider?.kind !== "slack" || !hasCommands(provider))
    throw new Error("Missing Slack provider")
  const secret = "fixture-signing-secret"
  const replies: Array<{
    channel: string | null
    user: string | null
    text: string
  }> = []
  const api = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname
      if (path.endsWith("/auth.test"))
        return Response.json({ ok: true, user_id: "U99", user: "fixture" })
      if (path.endsWith("/users.info"))
        return Response.json({ ok: true, user: { id: "U10", name: "owner" } })
      if (path.endsWith("/chat.postEphemeral")) {
        const body = new URLSearchParams(await request.text())
        replies.push({
          channel: body.get("channel"),
          user: body.get("user"),
          text: body.get("text") ?? "",
        })
        return Response.json({ ok: true, message_ts: "5.0" })
      }
      return Response.json({ ok: false, error: "unexpected_method" })
    },
  })
  const env = {
    SLACK_API_URL: `${api.url.origin}/`,
    TEST_CHAT_BOT_TOKEN: "fixture-token",
    TEST_CHAT_SIGNING_SECRET: secret,
  }
  using _environment = chatEnvironment(env)
  const monitor = new MonitorReadiness(result.genesis, 100, 100, () => 0)
  monitor.observe({
    kind: "health",
    genesis: result.genesis,
    version: result.version,
    state: {
      kind: "ready",
      sequence: result.sequence,
      block: { ...result.block, number: 12_345 },
      finalized: { ...correction.block, number: 12_340 },
    },
  })
  const monitors = new Map<Hex, MonitorActivity>([
    [result.genesis, monitor],
    [otherGenesis, "restarting"],
  ])
  const webhook = slackWebhook(
    provider,
    fixtureCommands(core, config, monitors),
  )
  function signed(body: string, contentType: string, key = secret, retry = 0) {
    const timestamp = String(Math.floor(Date.now() / 1000))
    const signature = createHmac("sha256", key)
      .update(`v0:${timestamp}:${body}`)
      .digest("hex")
    return webhook.fetch(
      new Request("http://localhost/chat/ops", {
        method: "POST",
        headers: {
          "content-type": contentType,
          "x-slack-signature": `v0=${signature}`,
          "x-slack-request-timestamp": timestamp,
          "x-slack-retry-num": String(retry),
        },
        body,
      }),
    )
  }
  const slash = (fields: Record<string, string> = {}, key = secret) =>
    signed(
      new URLSearchParams({
        command: "/fellow",
        text: `ack ${issue.id}`,
        team_id: "T10",
        channel_id: "C10",
        user_id: "U10",
        trigger_id: "typed-ack",
        ...fields,
      }).toString(),
      "application/x-www-form-urlencoded",
      key,
    )
  const button = (trigger: string) =>
    signed(
      new URLSearchParams({
        payload: JSON.stringify({
          type: "block_actions",
          team: { id: "T10" },
          channel: { id: "C10" },
          user: { id: "U10" },
          container: { type: "message", message_ts: "4.0" },
          trigger_id: trigger,
          actions: [{ action_id: ackActionId, value: deliveryId }],
        }),
      }).toString(),
      "application/x-www-form-urlencoded",
    )
  const commands = () => core.db.select().from(chatCommands).all()
  let deliveryId = ""
  const mention = (eventId: string, text: string, retry = 0) =>
    signed(
      JSON.stringify({
        type: "event_callback",
        team_id: "T10",
        event_id: eventId,
        event: {
          type: "app_mention",
          channel: "C10",
          user: "U10",
          ts: eventId === "E10" ? "10.0" : "11.0",
          text: `<@U99> ${text}`,
        },
      }),
      "application/json",
      secret,
      retry,
    )
  try {
    await webhook.initialize()
    expect((await slash({}, "invalid-signing-secret")).status).toBe(401)
    expect((await slash({ team_id: "T11" })).status).toBe(403)
    expect((await slash({ user_id: "U11", text: "status" })).ok).toBe(true)
    expect((await slash({ channel_id: "C11", text: "status" })).ok).toBe(true)
    expect(commands()).toHaveLength(0)

    handleResult(core, config, { ...result, outcome: violation })
    expect(
      (await slash({ text: "status", trigger_id: "agent-status" })).ok,
    ).toBe(true)
    expect(commands()).toHaveLength(0)
    deliveryId = core.db.select().from(actions).get()?.id ?? ""
    expect((await button("click")).ok).toBe(true)
    expect(commands().map(({ eventId }) => eventId)).toEqual(["button:click"])
    expect((await button("click")).ok).toBe(true)
    expect(commands()).toHaveLength(1)

    handleResult(core, config, {
      ...result,
      sequence: 3,
      id: "pass",
      outcome: { kind: "evaluated", status: "ok", message: "Resolved" },
    })
    expect((await button("stale-click")).ok).toBe(true)
    const stale = () =>
      commands().find(({ eventId }) => eventId === "button:stale-click")
    expect(stale()?.issueScope).toBeNull()
    core.native.exec(`CREATE TEMP TRIGGER fail_chat_commit BEFORE INSERT ON chat_commands
      BEGIN SELECT RAISE(ABORT, 'fixture commit failure'); END;`)
    expect((await mention("E10", `ack ${issue.id}`)).status).toBe(500)
    expect(commands()).toHaveLength(2)
    core.native.exec("DROP TRIGGER fail_chat_commit")
    expect((await mention("E10", `ack ${issue.id}`, 1)).ok).toBe(true)
    expect(isAcknowledged(core, issue)).toBe(true)
    expect(commands()).toHaveLength(3)
    expect((await slash()).ok).toBe(true)
    expect(commands()).toHaveLength(4)
    expect((await mention("E11", `status ${issue.id}`)).ok).toBe(true)
    handleResult(core, config, {
      ...correction,
      sequence: 4,
      orphanedResultId: "pass",
    })
    expect((await button("stale-click")).ok).toBe(true)
    expect(stale()?.issueScope).toBeNull()
    expect(commands()).toHaveLength(4)
    const clear = { text: `unack ${issue.id}`, trigger_id: "clear" }
    expect((await slash({ ...clear, user_id: "U11" })).ok).toBe(true)
    expect(isAcknowledged(core, issue)).toBe(true)
    expect((await slash(clear)).ok).toBe(true)
    expect((await slash()).ok).toBe(true)
    expect(isAcknowledged(core, issue)).toBe(false)
    expect((await slash({ trigger_id: "new-ack" })).ok).toBe(true)
    expect((await slash(clear)).ok).toBe(true)
    expect(isAcknowledged(core, issue)).toBe(true)
    const until = AbortSignal.timeout(2000)
    while (replies.length < 8) {
      until.throwIfAborted()
      await Bun.sleep(10)
    }
    expect(
      replies.every(({ channel, user }) => channel === "C10" && user === "U10"),
    ).toBe(true)
    expect(replies.map(({ text }) => text)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("Acknowledgment recorded"),
        expect.stringContaining("no longer identifies"),
        expect.stringContaining("Latest check result ok"),
      ]),
    )
    const statusReplies = replies.filter(({ text }) =>
      text.startsWith("Agent Fellow status"),
    )
    expect(statusReplies).toHaveLength(1)
    expect(statusReplies[0]?.text).toMatchSnapshot("agent status")
  } finally {
    await webhook.close()
    await api.stop(true)
  }
})
