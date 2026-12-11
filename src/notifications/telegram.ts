import { MemoryStateAdapter } from "@chat-adapter/state-memory"
import { TelegramAdapter } from "@chat-adapter/telegram"
import { Chat, ConsoleLogger } from "chat"
import { z } from "zod"
import type { Config, TelegramProvider } from "../config.ts"
import { parseAlertAction, parseChatCommand } from "../core/chat-commands.ts"
import type { DatabaseConnection } from "../db/connection.ts"
import {
  commandEvent,
  commandHandler,
  commandReplies,
  credential,
  runWebhook,
} from "./commands.ts"
import { telegramDestination } from "./destinations.ts"
import { ackActionId } from "./message.ts"

const logger = new ConsoleLogger("silent")
const message = z.object({
  message_id: z.number(),
  text: z.string().optional(),
})
const callback = z.object({ id: z.string() })

class TelegramWebhookAdapter extends TelegramAdapter {
  protected override telegramFetch<TResult>(
    method: string,
    payload?: Record<string, unknown> | FormData,
    request?: { signal?: AbortSignal; timeoutMs?: number },
  ) {
    // Bound callback acknowledgments and replies before webhook shutdown drains them.
    const timeoutMs = Math.min(request?.timeoutMs ?? Infinity, 2000)
    return super.telegramFetch<TResult>(method, payload, {
      ...request,
      timeoutMs,
    })
  }
}

class TelegramCommandState extends MemoryStateAdapter {
  override async setIfNotExists(key: string, value: unknown, ttlMs?: number) {
    // Let SQLite deduplicate commands after committing their effects.
    if (key.startsWith("telegram:webhook-update:")) return true
    return super.setIfNotExists(key, value, ttlMs)
  }
}

export function telegramWebhook(
  core: DatabaseConnection,
  config: Config,
  provider: TelegramProvider,
  commands: NonNullable<TelegramProvider["commands"]>,
) {
  const id = provider.id
  const adapter = new TelegramWebhookAdapter({
    botToken: credential(provider.botTokenEnv, id),
    secretToken: credential(commands.signingSecretEnv, id),
    allowedUserIds: commands.ownerUserIds,
    mode: "webhook",
    persistThreadHistory: false,
    logger,
  })
  const chat = new Chat({
    userName: "agent-fellow",
    adapters: { telegram: adapter },
    state: new TelegramCommandState(),
    concurrency: "concurrent",
    logger,
  })
  const execute = commandHandler(core, config, provider, commands)
  const replies = commandReplies(id)
  const handle = (...args: Parameters<typeof commandEvent>) => {
    const event = commandEvent(...args)
    const text = event && execute(event)
    if (text && event)
      replies.track(
        adapter.postChannelMessage(event.destination, { raw: text }),
      )
  }
  chat.onSlashCommand("/fellow", (event) => {
    const raw = message.safeParse(event.raw)
    if (raw.success)
      handle(
        event.channel.id,
        event.user,
        `message:${event.channel.id}:${raw.data.message_id}`,
        parseChatCommand(event.text),
      )
  })
  chat.onNewMention((thread, incoming) => {
    const raw = message.safeParse(incoming.raw)
    if (!raw.success || !raw.data.text || !telegramDestination(thread.id))
      return
    const text = raw.data.text.replace(/^\s*@\w+\s+/u, "")
    handle(
      thread.id,
      incoming.author,
      `message:${thread.id}:${raw.data.message_id}`,
      parseChatCommand(text),
    )
  })
  chat.onAction(ackActionId, (event) => {
    const raw = callback.safeParse(event.raw)
    if (!raw.success || !event.value) return
    handle(
      event.threadId,
      event.user,
      `button:${raw.data.id}`,
      parseAlertAction(event.value),
    )
  })
  return {
    initialize: () => chat.initialize(),
    fetch: (request: Request) =>
      runWebhook(request, chat.webhooks.telegram, id),
    async close() {
      await replies.drain()
      await chat.shutdown()
    },
  }
}
