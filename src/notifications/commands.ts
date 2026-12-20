import type { Author, WebhookOptions } from "chat"
import {
  type ChatProvider,
  type Config,
  ConfigurationError,
  type ScriptProvider,
} from "../config.ts"
import { type ChatCommand, executeChatCommand } from "../core/chat-commands.ts"
import type { DatabaseConnection } from "../db/connection.ts"
import { createLogger } from "../logger.ts"

const log = createLogger()

export type CommandEvent = {
  destination: string
  ownerUserId: string
  eventId: string
  command?: ChatCommand
}

export function commandEvent(
  destination: string,
  author: Author,
  eventId: string | undefined,
  command: ChatCommand | undefined,
): CommandEvent | undefined {
  if (author.isBot === true || author.isMe || !eventId) return
  return { destination, ownerUserId: author.userId, eventId, command }
}

export type CommandHandler = (event: CommandEvent) => string | undefined

export function bindChatCommands(
  core: DatabaseConnection,
  config: Config,
  agentStatus: () => string,
) {
  return (
    {
      id: providerId,
      kind,
    }: Pick<Exclude<ChatProvider, ScriptProvider>, "id" | "kind">,
    {
      channelIds,
      ownerUserIds,
    }: {
      channelIds: readonly string[]
      ownerUserIds: readonly string[]
    },
  ): CommandHandler => {
    const allowedDestinations = new Set(
      channelIds.map((channel) => `${kind}:${channel}`),
    )
    const owners = new Set(ownerUserIds)
    return (event) => {
      if (
        !allowedDestinations.has(event.destination) ||
        !owners.has(event.ownerUserId)
      )
        return
      if (!event.eventId || event.eventId.length > 512) return
      if (event.command?.kind === "status") return agentStatus()
      return event.command
        ? executeChatCommand(
            core,
            config,
            { ...event, providerId },
            event.command,
          )
        : "Use status [issue-id] or ack <issue-id>."
    }
  }
}

export function credential(key: string, providerId: string) {
  const value = process.env[key]
  if (!value)
    throw new ConfigurationError(
      `Missing chat credential ${key} for provider ${providerId}`,
    )
  return value
}

export function webhookCommands(
  providerId: string,
  execute: CommandHandler,
  sendReply: (event: CommandEvent, text: string) => Promise<unknown>,
) {
  const pending = new Set<Promise<unknown>>()
  return {
    handle(...args: Parameters<typeof commandEvent>) {
      const event = commandEvent(...args)
      if (!event) return
      const text = execute(event)
      if (!text) return
      const reply = sendReply(event, text).catch(() =>
        log.warn({ provider: providerId }, "Chat command reply failed"),
      )
      pending.add(reply)
      void reply.then(() => pending.delete(reply))
    },
    async drain() {
      await Promise.all(pending)
    },
  }
}

export async function runWebhook(
  request: Request,
  handle: (request: Request, options: WebhookOptions) => Promise<Response>,
  providerId: string,
) {
  const work: Promise<boolean>[] = []
  const response = await handle(request, {
    deduplicate: false,
    propagateHandlerErrors: true,
    waitUntil: (task) =>
      work.push(
        task.then(
          () => true,
          () => false,
        ),
      ),
  }).catch(() => undefined)
  // Commit commands before accepting the delivery. Provider replies are separate.
  const settled = await Promise.all(work)
  if (response && settled.every(Boolean)) return response
  log.warn({ provider: providerId }, "Chat command processing failed")
  return new Response(null, { status: 500 })
}
