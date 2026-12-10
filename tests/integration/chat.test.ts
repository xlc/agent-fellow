import { expect, test } from "bun:test"
import { createHmac } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { validateConfig } from "../../src/config.ts"
import {
  claimNotification,
  finishNotification,
} from "../../src/core/actions.ts"
import {
  executeChatCommand,
  isAcknowledged,
} from "../../src/core/chat-commands.ts"
import type { ResultFrame } from "../../src/core/protocol.ts"
import { handleResult } from "../../src/core/rules.ts"
import { openCoreDatabase } from "../../src/db/core-repository.ts"
import {
  actions,
  chatCommands,
  observations,
} from "../../src/db/core-schema.ts"
import { ackActionId } from "../../src/notifications/slack.ts"
import { slackWebhook } from "../../src/notifications/webhook.ts"
import { monitorReplayFixture } from "../fixtures/monitor-replay.ts"

const { result, correction } = monitorReplayFixture()
const issue = {
  id: "issuance-gap",
  genesis: result.genesis,
  checkId: result.checkId,
  revision: result.revision,
  status: "error",
  condition: "issuance-shortfall",
} as const
const slack = {
  id: "ops",
  kind: "slack",
  botTokenEnv: "TEST_CHAT_BOT_TOKEN",
  commands: {
    signingSecretEnv: "TEST_CHAT_SIGNING_SECRET",
    teamId: "T10",
    ownerUserIds: ["U10"],
    channelIds: ["C10"],
  },
} as const
const violation = {
  kind: "evaluated",
  status: "error",
  message: "Issuance changed",
  condition: issue.condition,
} as const

function fixtureConfig() {
  return validateConfig(
    {
      chatProviders: [slack],
      chatWebhook: { port: 8080 },
      notifications: [
        { id: "ops", providerId: "ops", destination: "slack:C10" },
      ],
      knownIssues: [issue],
      chains: [
        {
          genesis: result.genesis,
          label: "Fixture",
          rpc: "ws://fixture",
          monitor: {
            invariants: [{ id: result.checkId, module: "./unused.ts" }],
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

test("a known finding survives restart and fork, ends on a surviving pass, and leaves evidence visible", () => {
  const dir = mkdtempSync(join(tmpdir(), "fellow-chat-"))
  const path = join(dir, "agent.sqlite")
  const config = fixtureConfig()
  let core = openCoreDatabase(path)
  const owner = {
    providerId: "ops",
    eventId: "slash:fixture",
    ownerUserId: "U10",
  }
  const ack = { kind: "ack", issueId: issue.id } as const
  const observe = (
    id: string,
    sequence: number,
    outcome: ResultFrame["outcome"] = violation,
  ) =>
    handleResult(
      core,
      config,
      {
        ...result,
        id,
        sequence,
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
  try {
    const reply = executeChatCommand(core, config, owner, ack)
    expect(reply).toContain("Acknowledgment recorded")
    core.close()
    core = openCoreDatabase(path)
    observe("first", 1)
    observe("unsupported", 2, { kind: "unsupported", reason: "fixture" })
    observe("deferred", 3, {
      kind: "deferred",
      reason: "fixture",
      migrationId: "test",
    })
    fork("first", 4)
    observe("replacement", 5)
    expect(countAlerts()).toBe(0)
    expect(core.db.select().from(observations).all()).toHaveLength(5)
    expect(isAcknowledged(core, issue)).toBe(true)
    expect(
      executeChatCommand(core, config, owner, {
        kind: "status",
        issueId: issue.id,
      }),
    ).toContain("result replacement")

    observe("different", 6, { ...violation, condition: "issuance-excess" })
    const send = claimNotification(core, 42)?.request
    if (!send) throw new Error("Different finding did not alert")
    expect(send.notice.resultId).toBe("different")
    finishNotification(
      core,
      send.attemptId,
      { status: "delivered", receipt: { messageId: "123" } },
      undefined,
      42,
    )
    fork("different", 7)
    expect(claimNotification(core, 43)?.request.notice).toMatchObject({
      kind: "correction",
      originalDeliveryId: send.deliveryId,
    })

    observe("pass", 8, { kind: "evaluated", status: "ok", message: "Healthy" })
    expect(isAcknowledged(core, issue)).toBe(false)
    fork("pass", 9)
    expect(isAcknowledged(core, issue)).toBe(true)
    observe("reverted-pass", 10)
    expect(countAlerts()).toBe(2)
    observe("final-pass", 11, {
      kind: "evaluated",
      status: "ok",
      message: "Healthy again",
    })
    expect(executeChatCommand(core, config, owner, ack)).toBe(reply)
    expect(isAcknowledged(core, issue)).toBe(false)
    observe("recurrence", 12)
    expect(countAlerts()).toBe(3)
    expect(core.db.select().from(chatCommands).all()).toHaveLength(1)
  } finally {
    core.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("Slack SDK accepts signed slash, mention and button events for owners in the configured conversation", async () => {
  const core = openCoreDatabase(":memory:")
  const config = fixtureConfig()
  const provider = config.chatProviders[0]
  if (provider?.kind !== "slack" || !provider.commands)
    throw new Error("Missing Slack provider")
  const secret = "fixture-signing-secret"
  const replies: string[] = []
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
        expect(body.get("channel")).toBe("C10")
        expect(body.get("user")).toBe("U10")
        replies.push(body.get("text") ?? "")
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
  const prior = Object.fromEntries(
    Object.keys(env).map((name) => [name, process.env[name]]),
  )
  for (const [name, value] of Object.entries(env)) process.env[name] = value
  const webhook = slackWebhook(core, config, {
    ...provider,
    commands: provider.commands,
  })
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
          actions: [
            { action_id: ackActionId, value: `${issue.genesis}/${result.id}` },
          ],
        }),
      }).toString(),
      "application/x-www-form-urlencoded",
    )
  const commands = () => core.db.select().from(chatCommands).all()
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
    expect((await slash({ user_id: "U11" })).ok).toBe(true)
    expect((await slash({ channel_id: "C11" })).ok).toBe(true)
    expect(commands()).toHaveLength(0)

    handleResult(core, config, { ...result, outcome: violation })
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
    const until = AbortSignal.timeout(2000)
    while (replies.length < 7) {
      until.throwIfAborted()
      await Bun.sleep(10)
    }
    expect(replies).toEqual(
      expect.arrayContaining([
        expect.stringContaining("Acknowledgment recorded"),
        expect.stringContaining("no longer identifies"),
        expect.stringContaining("Latest check result ok"),
      ]),
    )
  } finally {
    await webhook.close()
    for (const [name, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    await api.stop(true)
    core.close()
  }
})
