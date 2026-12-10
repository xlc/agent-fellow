import { once } from "node:events"
import type { Author } from "chat"
import { z } from "zod"
import type { Config, SlackProvider } from "../config.ts"
import { parseAlertAction, parseChatCommand } from "../core/chat-commands.ts"
import type { DatabaseConnection } from "../db/connection.ts"
import {
  commandEvent,
  commandHandler,
  commandReplies,
  credential,
  runWebhook,
} from "./commands.ts"
import { slackChannel } from "./destinations.ts"
import { ackActionId } from "./message.ts"
import { createSlackCommandChat } from "./slack.ts"
import { telegramWebhook } from "./telegram.ts"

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

export function slackWebhook(
  core: DatabaseConnection,
  config: Config,
  provider: SlackProvider,
  commands: NonNullable<SlackProvider["commands"]>,
) {
  const { id } = provider
  const { adapter, chat } = createSlackCommandChat(
    credential(provider.botTokenEnv, id),
    credential(commands.signingSecretEnv, id),
  )
  const replies = commandReplies(id)
  const execute = commandHandler(
    core,
    config,
    id,
    commands.channelIds.map((channel) => `slack:${channel}`),
    commands.ownerUserIds,
  )

  function handle(
    channelId: string,
    author: Author,
    eventId: string | undefined,
    command: ReturnType<typeof parseChatCommand>,
  ) {
    const channel = slackChannel(channelId)
    if (!channel) return
    const event = commandEvent(channelId, author, eventId, command)
    const text = event && execute(event)
    if (text)
      replies.track(
        adapter.webClient.chat.postEphemeral({
          channel,
          user: author.userId,
          text,
          blocks: [{ type: "section", text: { type: "plain_text", text } }],
        }),
      )
  }

  chat.onSlashCommand("/fellow", (event) => {
    handle(
      event.channel.id,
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
      thread.channelId,
      message.author,
      message.id && `mention:${thread.channelId}:${message.id}`,
      parseChatCommand(text),
    )
  })
  chat.onAction(ackActionId, (event) => {
    if (!event.thread || !event.value) return
    handle(
      event.thread.channelId,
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
      return runWebhook(request, chat.webhooks.slack, id)
    },
    async close() {
      await replies.drain()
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
          slackWebhook(core, config, provider, provider.commands),
        )
      if (provider.kind === "telegram" && provider.commands)
        routes.set(
          `/chat/${provider.id}`,
          telegramWebhook(core, config, provider, provider.commands),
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
