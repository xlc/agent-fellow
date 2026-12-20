import type { Author, WebhookOptions } from "chat"
import {
  type ChatProvider,
  type Config,
  ConfigurationError,
  type ScriptProvider,
} from "../config.ts"
import {
  applyAcknowledgment,
  type ChatCommand,
  chatHelp,
  recordCommand,
} from "../core/chat-commands.ts"
import { chatView } from "../core/chat-views.ts"
import type { IdleChecks } from "../core/scheduled-checks.ts"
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

export type CommandHandler = (
  event: CommandEvent,
  push: (text: string) => void,
) => string | undefined

export function bindChatCommands(
  core: DatabaseConnection,
  config: Config,
  {
    signal,
    agentStatus,
    idleChecks,
    minuteMs = 60_000,
  }: {
    signal: AbortSignal
    agentStatus: () => string
    idleChecks: Pick<IdleChecks, "get">
    minuteMs?: number
  },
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
    const watches = new Map<string, ReturnType<typeof setInterval>>()
    signal.addEventListener(
      "abort",
      () => {
        for (const timer of watches.values()) clearInterval(timer)
        watches.clear()
      },
      { once: true },
    )
    return (event, push) => {
      if (
        signal.aborted ||
        !allowedDestinations.has(event.destination) ||
        !owners.has(event.ownerUserId)
      )
        return
      if (!event.eventId || event.eventId.length > 512) return
      const { command, destination, ownerUserId } = event
      if (!command || command.kind === "help") return chatHelp
      const identity = { ...event, providerId }
      switch (command.kind) {
        case "status":
          return agentStatus()
        case "ack":
        case "unack":
        case "ack-alert":
        case "ack-message":
          return applyAcknowledgment(core, config, identity, command)
        case "run": {
          const chain = config.chains[command.chain - 1]
          const check = chain?.checks.find(
            (check) => check.id === command.checkId,
          )
          const wake = check && idleChecks.get(check)
          const reply = !check
            ? "Unknown scheduled check. Use status and checks <chain> to find scheduled checks."
            : wake
              ? `Requested ${check.id} now. Use check ${command.chain} ${check.id} for results.`
              : `${check.id} is running or its chain session is unavailable.`
          if (!recordCommand(core, identity, reply)) return
          wake?.()
          return reply
        }
        case "watch":
        case "unwatch":
          break
        default:
          return chatView(core, config, command)
      }

      const key = JSON.stringify([destination, ownerUserId])
      const previous = watches.get(key)
      const reply =
        command.kind === "watch"
          ? `Status every minute for ${command.minutes} min. Use unwatch to stop.\n${agentStatus()}`
          : previous
            ? "Stopped your status updates here."
            : "No active watch here."
      if (!recordCommand(core, identity, reply)) return
      clearInterval(previous)
      watches.delete(key)
      if (command.kind === "watch") {
        let remaining = command.minutes
        const timer = setInterval(() => {
          if (--remaining === 0) {
            clearInterval(timer)
            watches.delete(key)
          }
          try {
            push(`${agentStatus()}${remaining ? "" : "\nWatch ended."}`)
          } catch {
            log.warn({ provider: providerId }, "Chat watch update failed")
          }
        }, minuteMs)
        watches.set(key, timer)
      }
      return reply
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
      const push = (text: string) => {
        const reply = sendReply(event, text).catch(() =>
          log.warn({ provider: providerId }, "Chat command reply failed"),
        )
        pending.add(reply)
        void reply.then(() => pending.delete(reply))
      }
      const text = execute(event, push)
      if (text) push(text)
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
