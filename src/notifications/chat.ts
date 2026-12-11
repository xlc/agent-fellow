import {
  Actions,
  type AdapterPostableMessage,
  Button,
  type CardElement,
  CardText,
  ConsoleLogger,
} from "chat"
import { z } from "zod"
import { slackChannel, telegramDestination } from "./destinations.ts"
import { ackActionId, ackLabel, renderNotification } from "./message.ts"
import {
  acceptedMessage,
  type NotificationRequest,
  type NotificationResult,
  rateLimited,
} from "./protocol.ts"
import { renderSlackMessage, slackClient } from "./slack.ts"

const logger = new ConsoleLogger("silent")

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
      return rateLimited((retryAfter ?? 0) * 1000)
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

export async function deliverBotMessage(
  destination: string,
  text: string,
  botToken: string | undefined,
  deliveryId?: string,
): Promise<NotificationResult> {
  if (!botToken) return { status: "permanent" }
  let posting = false
  try {
    const channel = slackChannel(destination)
    if (channel) {
      const client = slackClient(botToken)
      const message = renderSlackMessage(text, deliveryId)
      posting = true
      const result = await client.chat.postMessage({
        channel,
        ...message,
        mrkdwn: false,
        parse: "none",
        link_names: false,
        unfurl_links: false,
        unfurl_media: false,
      })
      return acceptedMessage(result.ts)
    }
    if (telegramDestination(destination)) {
      const { createTelegramAdapter } = await import("@chat-adapter/telegram")
      const adapter = createTelegramAdapter({
        botToken,
        longMessages: "truncate",
        logger,
      })
      const message = telegramAlert(text, deliveryId)
      posting = true
      const result = await adapter.postChannelMessage(destination, message)
      return acceptedMessage(result.id)
    }
    return { status: "permanent" }
  } catch (error) {
    return classify(error, posting)
  }
}

export async function deliverChatMessage(
  destination: string,
  text: string,
  deliveryId?: string,
): Promise<NotificationResult> {
  if (destination.startsWith("matrix:")) {
    const { deliverMatrix, matrixFailure, matrixSettings } = await import(
      "./matrix.ts"
    )
    const settings = matrixSettings()
    if (!settings) return { status: "permanent" }
    try {
      return await deliverMatrix(settings, destination, text)
    } catch (error) {
      return matrixFailure(error)
    }
  }
  const token = destination.startsWith("slack:")
    ? process.env.SLACK_BOT_TOKEN
    : process.env.TELEGRAM_BOT_TOKEN
  return deliverBotMessage(destination, text, token, deliveryId)
}

export async function deliverNotification(
  request: NotificationRequest,
  ackButton = false,
): Promise<NotificationResult> {
  if (request.operation === "reconcile") return { status: "unknown" }
  const { notice } = request
  const deliveryId =
    ackButton && notice.kind === "alert" && notice.branch.kind === "provisional"
      ? request.deliveryId
      : undefined
  return deliverChatMessage(
    request.destination,
    renderNotification(request),
    deliveryId,
  )
}

export function telegramAlert(
  text: string,
  deliveryId?: string,
): AdapterPostableMessage {
  if (!deliveryId) return { raw: text }
  return {
    card: {
      type: "card",
      children: [
        CardText(text),
        Actions([
          Button({ id: ackActionId, label: ackLabel, value: deliveryId }),
        ]),
      ],
    } satisfies CardElement,
  }
}
