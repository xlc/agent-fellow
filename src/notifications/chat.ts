import { createMemoryState } from "@chat-adapter/state-memory"
import { Chat, ConsoleLogger } from "chat"
import { z } from "zod"
import type {
  NotificationDelivery,
  NotificationRequest,
  NotificationResult,
} from "./protocol.ts"

const logger = new ConsoleLogger("silent")
const singleLine = (s: string, limit: number) =>
  s.slice(0, limit).replace(/\s+/gu, " ").replaceAll("@", "＠").toWellFormed()
const blockLabel = (block: { number: number; hash: string }) =>
  `#${block.number} ${block.hash}`

export function renderNotification(delivery: NotificationDelivery) {
  const { notice } = delivery
  const lines = [
    notice.kind === "alert" ? `Invariant ${notice.status}` : "Fork correction",
    `${singleLine(delivery.label, 96)} ${delivery.genesis}`,
    `Check ${delivery.checkId} (revision ${delivery.revision})`,
    `Observed block ${blockLabel(notice.block)}`,
    `Result ${notice.resultId}`,
    `Incident ${delivery.incidentId}`,
    `Delivery ${delivery.deliveryId}`,
  ]
  const branch = notice.kind === "correction" ? notice : notice.branch
  if (branch.kind === "provisional") lines.push("Branch provisional")
  else
    lines.push(
      `Observed block orphaned. Replacement ${blockLabel(branch.replacement)}`,
    )
  if (notice.kind === "correction")
    lines.push(`Original delivery ${notice.originalDeliveryId}`)
  else lines.push(singleLine(notice.message, 1200))
  return lines.join("\n")
}

const providerError = z.object({
  code: z.string(),
  retryAfter: z.number().optional(),
  data: z.object({ error: z.string().optional() }).optional(),
})
function classify(error: unknown, posting: boolean): NotificationResult {
  const parsed = providerError.safeParse(error)
  if (parsed.success) {
    const { code, data, retryAfter } = parsed.data
    if (code === "RATE_LIMITED" || code === "slack_webapi_rate_limited_error") {
      const ms = (retryAfter ?? 0) * 1000
      return Number.isSafeInteger(ms) && ms > 0
        ? { status: "retryable", retryAfterMs: ms }
        : { status: "retryable" }
    }
    if (
      [
        "AUTH_FAILED",
        "NOT_FOUND",
        "PERMISSION_DENIED",
        "VALIDATION_ERROR",
      ].includes(code)
    )
      return { status: "permanent" }
    if (
      code === "slack_webapi_platform_error" &&
      [
        "invalid_auth",
        "token_revoked",
        "not_authed",
        "channel_not_found",
        "not_in_channel",
        "is_archived",
        "missing_scope",
      ].includes(data?.error ?? "")
    )
      return { status: "permanent" }
  }
  return { status: posting ? "unknown" : "retryable" }
}

async function openDestination(destination: string) {
  const channel = /^slack:([CGD][A-Z0-9]+)$/.exec(destination)?.[1]
  if (channel && process.env.SLACK_BOT_TOKEN) {
    const { createSlackAdapter } = await import("@chat-adapter/slack")
    const adapter = createSlackAdapter({
      botToken: process.env.SLACK_BOT_TOKEN,
      // Outbound only. No webhook listener or signing credential is needed.
      signingSecret: crypto.randomUUID(),
      mode: "webhook",
      logger,
      webClientOptions: {
        retryConfig: { retries: 0 },
        rejectRateLimitedCalls: true,
      },
    })
    return {
      chat: new Chat({
        userName: "agent-fellow",
        adapters: { slack: adapter },
        state: createMemoryState(),
        logger,
      }),
      async post(text: string) {
        const result = await adapter.webClient.chat.postMessage({
          channel,
          text: text
            .replaceAll("&", "&amp;")
            .replaceAll("<", "&lt;")
            .replaceAll(">", "&gt;"),
          mrkdwn: false,
          parse: "none",
          link_names: false,
          unfurl_links: false,
          unfurl_media: false,
        })
        return result.ts
      },
    }
  }
  if (
    /^telegram:-?[1-9]\d*(?::[1-9]\d*)?$/.test(destination) &&
    process.env.TELEGRAM_BOT_TOKEN
  ) {
    const { createTelegramAdapter } = await import("@chat-adapter/telegram")
    const adapter = createTelegramAdapter({
      botToken: process.env.TELEGRAM_BOT_TOKEN,
      mode: "webhook",
      secretToken: crypto.randomUUID(),
      persistThreadHistory: false,
      longMessages: "truncate",
      logger,
    })
    return {
      chat: new Chat({
        userName: "agent-fellow",
        adapters: { telegram: adapter },
        state: createMemoryState(),
        logger,
      }),
      async post(text: string) {
        const result = await adapter.postChannelMessage(destination, {
          raw: text,
        })
        return result.id
      },
    }
  }
}

export async function deliverNotification(
  request: NotificationRequest,
): Promise<NotificationResult> {
  if (request.operation === "reconcile") return { status: "unknown" }
  if (request.destination.startsWith("matrix:")) {
    const { deliverMatrix } = await import("./matrix.ts")
    return deliverMatrix(
      request.destination.slice("matrix:".length),
      renderNotification(request),
    )
  }
  let route: Awaited<ReturnType<typeof openDestination>>
  let posting = false
  try {
    route = await openDestination(request.destination)
    if (!route) return { status: "permanent" }
    await route.chat.initialize()
    const text = renderNotification(request)
    posting = true
    const messageId = await route.post(text)
    return messageId
      ? { status: "delivered", receipt: { messageId } }
      : { status: "unknown" }
  } catch (error) {
    return classify(error, posting)
  } finally {
    await route?.chat.shutdown().catch(() => {})
  }
}
