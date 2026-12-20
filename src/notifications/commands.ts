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
import type { UpdateIdentity } from "../update/protocol.ts"

const log = createLogger()

type BuiltInProvider = Exclude<ChatProvider, ScriptProvider>
export type CommandProvider<P extends BuiltInProvider = BuiltInProvider> = P & {
  commands: NonNullable<P["commands"]>
}

export function hasCommands(
  provider: ChatProvider,
): provider is CommandProvider {
  return provider.kind !== "script" && !!provider.commands
}

export function isCommandOwner(
  provider: ChatProvider,
  ownerUserId: string,
  destination: string,
) {
  return (
    hasCommands(provider) &&
    provider.commands.ownerUserIds.includes(ownerUserId) &&
    provider.commands.channelIds.some(
      (channel) => destination === `${provider.kind}:${channel}`,
    )
  )
}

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
  provider: CommandProvider,
  event: CommandEvent,
  push: (text: string) => void,
) => string | undefined | Promise<string | undefined>

export function createCommandHandler(
  core: DatabaseConnection,
  config: Config,
  {
    signal,
    agentStatus,
    idleChecks,
    requestUpdate,
    minuteMs = 60_000,
  }: {
    signal: AbortSignal
    agentStatus: () => string
    idleChecks: Pick<IdleChecks, "get">
    requestUpdate?: (identity: UpdateIdentity) => Promise<string | undefined>
    minuteMs?: number
  },
): CommandHandler {
  const watches = new Map<string, ReturnType<typeof setInterval>>()
  function stopWatch(key: string) {
    clearInterval(watches.get(key))
    watches.delete(key)
  }
  signal.addEventListener(
    "abort",
    () => {
      for (const key of watches.keys()) stopWatch(key)
    },
    { once: true },
  )
  return (provider, event, push) => {
    const { id: providerId, commands } = provider
    const { command, destination, ownerUserId, eventId } = event
    if (signal.aborted || !eventId || eventId.length > 512) return
    if (!isCommandOwner(provider, ownerUserId, destination)) return
    const canUpdate = config.dryRun && commands.allowUpdate && requestUpdate
    if (!command || command.kind === "help")
      return canUpdate
        ? `${chatHelp}\nupdate — install the current published release`
        : chatHelp
    const identity = { providerId, eventId, ownerUserId, destination }
    switch (command.kind) {
      case "status":
        return agentStatus()
      case "update":
        return canUpdate
          ? canUpdate(identity)
          : "Chat updates are disabled for this service or provider."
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

    const key = JSON.stringify([providerId, destination, ownerUserId])
    const reply =
      command.kind === "watch"
        ? `Status every minute for ${command.minutes} min. Use unwatch to stop.\n${agentStatus()}`
        : watches.has(key)
          ? "Stopped your status updates here."
          : "No active watch here."
    if (!recordCommand(core, identity, reply)) return
    stopWatch(key)
    if (command.kind === "watch") {
      let remaining = command.minutes
      const timer = setInterval(() => {
        if (--remaining === 0) stopWatch(key)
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

export function credential(key: string, providerId: string) {
  const value = process.env[key]
  if (!value)
    throw new ConfigurationError(
      `Missing chat credential ${key} for provider ${providerId}`,
    )
  return value
}

export function webhookCommands(
  provider: CommandProvider,
  execute: CommandHandler,
  sendReply: (event: CommandEvent, text: string) => Promise<unknown>,
) {
  const pending = new Set<Promise<unknown>>()
  return {
    async handle(...args: Parameters<typeof commandEvent>) {
      const event = commandEvent(...args)
      if (!event) return
      const push = (text: string) => {
        const reply = sendReply(event, text).catch(() =>
          log.warn({ provider: provider.id }, "Chat command reply failed"),
        )
        pending.add(reply)
        void reply.then(() => pending.delete(reply))
      }
      const text = await execute(provider, event, push)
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
