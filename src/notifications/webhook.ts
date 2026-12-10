import { once } from "node:events"
import type { Author } from "chat"
import { z } from "zod"
import {
  type Config,
  ConfigurationError,
  type SlackProvider,
} from "../config.ts"
import {
  executeChatCommand,
  parseAlertAction,
  parseChatCommand,
} from "../core/chat-commands.ts"
import type { DatabaseConnection } from "../db/connection.ts"
import { createLogger } from "../logger.ts"
import { slackChannel } from "./destinations.ts"
import { ackActionId, createSlack } from "./slack.ts"

const envelope = z.object({
  type: z.string(),
  team_id: z.string().optional(),
  is_ext_shared_channel: z.boolean().optional(),
  team: z.object({ id: z.string() }).nullish(),
})
const mention = z.object({
  type: z.literal("app_mention"),
  text: z.string(),
})

async function acceptsTeam(request: Request, teamId: string) {
  const body = await request.clone().text()
  if (
    request.headers
      .get("content-type")
      ?.includes("application/x-www-form-urlencoded")
  ) {
    const form = new URLSearchParams(body)
    const payload = form.get("payload")
    if (payload === null) return form.get("team_id") === teamId
    const event = envelope.safeParse(JSON.parse(payload))
    return event.success && event.data.team?.id === teamId
  }
  const event = envelope.safeParse(JSON.parse(body))
  if (!event.success) return false
  if (event.data.type === "url_verification") return true
  return event.data.team_id === teamId && !event.data.is_ext_shared_channel
}

function credential(key: string, providerId: string) {
  const value = process.env[key]
  if (!value)
    throw new ConfigurationError(
      `Missing chat credential ${key} for provider ${providerId}`,
    )
  return value
}

export function slackWebhook(
  core: DatabaseConnection,
  config: Config,
  provider: SlackProvider & {
    commands: NonNullable<SlackProvider["commands"]>
  },
) {
  const { id, commands } = provider
  const log = createLogger().child({ provider: id })
  const { adapter, chat } = createSlack(
    credential(provider.botTokenEnv, id),
    credential(commands.signingSecretEnv, id),
    2000,
  )
  const replies = new Set<Promise<void>>()

  function handle(
    channel: string | undefined,
    author: Author,
    eventId: string | undefined,
    command: ReturnType<typeof parseChatCommand>,
  ) {
    if (!channel || !commands.channelIds.includes(channel)) return
    if (
      author.isBot ||
      author.isMe ||
      !commands.ownerUserIds.includes(author.userId)
    )
      return
    if (!eventId || eventId.length > 512) return
    const text = command
      ? executeChatCommand(
          core,
          config,
          { providerId: id, eventId, ownerUserId: author.userId },
          command,
        )
      : "Use status [issue-id] or ack <issue-id>."
    const reply = adapter.webClient.chat
      .postEphemeral({
        channel,
        user: author.userId,
        text,
        blocks: [{ type: "section", text: { type: "plain_text", text } }],
      })
      .then(
        () => {},
        () => {
          log.warn("Chat command reply failed")
        },
      )
    replies.add(reply)
    void reply.then(() => replies.delete(reply))
  }

  chat.onSlashCommand("/fellow", (event) => {
    handle(
      slackChannel(event.channel.id),
      event.user,
      event.triggerId && `slash:${event.triggerId}`,
      parseChatCommand(event.text),
    )
  })
  chat.onNewMention((thread, message) => {
    const raw = mention.safeParse(message.raw)
    if (!raw.success) return
    const text = raw.data.text.replace(/^\s*<@[UW][A-Z0-9]+>\s+/u, "")
    handle(
      slackChannel(thread.channelId),
      message.author,
      message.id && `mention:${thread.channelId}:${message.id}`,
      parseChatCommand(text),
    )
  })
  chat.onAction(ackActionId, (event) => {
    if (!event.thread || !event.value) return
    handle(
      slackChannel(event.thread.channelId),
      event.user,
      event.triggerId && `button:${event.triggerId}`,
      parseAlertAction(event.value),
    )
  })

  return {
    initialize: () => chat.initialize(),
    async fetch(request: Request): Promise<Response> {
      let accepted: boolean
      try {
        accepted = await acceptsTeam(request, commands.teamId)
      } catch {
        return new Response(null, { status: 400 })
      }
      if (!accepted) return new Response(null, { status: 403 })
      const work: Promise<boolean>[] = []
      let response: Response | undefined
      try {
        response = await chat.webhooks.slack(request, {
          // SQLite owns command deduplication across process restarts.
          deduplicate: false,
          propagateHandlerErrors: true,
          waitUntil(task) {
            work.push(
              task.then(
                () => true,
                () => false,
              ),
            )
          },
        })
      } catch {}
      // Drain every command before responding. Ephemeral replies run separately.
      const settled = await Promise.all(work)
      if (response && settled.every(Boolean)) return response
      log.warn("Chat command processing failed")
      return new Response(null, { status: 500 })
    },
    async close() {
      await Promise.all(replies)
      await chat.shutdown()
    },
  }
}

export async function runChatWebhook(
  core: DatabaseConnection,
  config: Config,
  signal: AbortSignal,
) {
  if (!config.chatWebhook || signal.aborted) return
  const routes = new Map<string, ReturnType<typeof slackWebhook>>()
  try {
    for (const provider of config.chatProviders) {
      if (provider.kind === "slack" && provider.commands)
        routes.set(
          `/chat/${provider.id}`,
          slackWebhook(core, config, {
            ...provider,
            commands: provider.commands,
          }),
        )
    }
    if (!routes.size) return
    await Promise.all([...routes.values()].map((route) => route.initialize()))
    if (signal.aborted) return
    const server = Bun.serve({
      ...config.chatWebhook,
      maxRequestBodySize: 64 * 1024,
      async fetch(request) {
        const route = routes.get(new URL(request.url).pathname)
        if (!route) return new Response(null, { status: 404 })
        if (request.method !== "POST")
          return new Response(null, { status: 405 })
        return route.fetch(request)
      },
    })
    try {
      await once(signal, "abort")
    } finally {
      await server.stop()
    }
  } finally {
    await Promise.all([...routes.values()].map((route) => route.close()))
  }
}
