import {
  Actions,
  type AdapterPostableMessage,
  Button,
  type CardElement,
  CardText,
  ConsoleLogger,
} from "chat"
import { z } from "zod"
import {
  matrixRoom,
  slackChannel,
  telegramDestination,
} from "./destinations.ts"
import { ackActionId, ackLabel, renderNotification } from "./message.ts"
import {
  acceptedMessage,
  type NotificationDelivery,
  type NotificationRequest,
  type NotificationResult,
  rateLimited,
} from "./protocol.ts"
import { renderSlackAlert, slackClient } from "./slack.ts"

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

async function prepareSend(
  request: NotificationDelivery,
  text: string,
  ackButton: boolean,
) {
  const { destination } = request
  const channel = slackChannel(destination)
  if (channel && process.env.SLACK_BOT_TOKEN) {
    const client = slackClient(process.env.SLACK_BOT_TOKEN)
    const message = renderSlackAlert(request, text, ackButton)
    return async () => {
      const result = await client.chat.postMessage({
        channel,
        ...message,
        mrkdwn: false,
        parse: "none",
        link_names: false,
        unfurl_links: false,
        unfurl_media: false,
      })
      return result.ts
    }
  }
  if (telegramDestination(destination) && process.env.TELEGRAM_BOT_TOKEN) {
    const { createTelegramAdapter } = await import("@chat-adapter/telegram")
    const adapter = createTelegramAdapter({
      botToken: process.env.TELEGRAM_BOT_TOKEN,
      longMessages: "truncate",
      logger,
    })
    const message = telegramAlert(
      text,
      ackButton &&
        request.notice.kind === "alert" &&
        request.notice.branch.kind === "provisional"
        ? request.deliveryId
        : undefined,
    )
    return async () =>
      (await adapter.postChannelMessage(destination, message)).id
  }
}

export async function deliverNotification(
  request: NotificationRequest,
  ackButton = false,
): Promise<NotificationResult> {
  if (request.operation === "reconcile") return { status: "unknown" }
  const text = renderNotification(request)
  const room = matrixRoom(request.destination)
  if (room) {
    const { deliverMatrix } = await import("./matrix.ts")
    return deliverMatrix(room, text)
  }
  let send: Awaited<ReturnType<typeof prepareSend>>
  try {
    send = await prepareSend(request, text, ackButton)
    return send ? acceptedMessage(await send()) : { status: "permanent" }
  } catch (error) {
    return classify(error, send !== undefined)
  }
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
