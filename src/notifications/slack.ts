import { SlackAdapter } from "@chat-adapter/slack"
import { createMemoryState } from "@chat-adapter/state-memory"
import { Chat, ConsoleLogger } from "chat"
import type { NotificationDelivery } from "./protocol.ts"

export const ackActionId = "agent-fellow-ack"

const logger = new ConsoleLogger("silent")
const webClientOptions = {
  retryConfig: { retries: 0 },
  rejectRateLimitedCalls: true,
}

class CommandSlackAdapter extends SlackAdapter {
  // Slack retries must reach the core until SQLite commits the command.
  protected override markEventDelivered() {}
}

export function slackClient(botToken: string) {
  return new SlackAdapter({
    botToken,
    // The SDK requires a signing secret in webhook mode. This adapter only sends.
    signingSecret: crypto.randomUUID(),
    logger,
    webClientOptions,
  }).webClient
}

export function createSlackCommandChat(
  botToken: string,
  signingSecret: string,
) {
  const adapter = new CommandSlackAdapter({
    botToken,
    signingSecret,
    mode: "webhook",
    unfurlWaitMs: 0,
    logger,
    webClientOptions: { ...webClientOptions, timeout: 2000 },
  })
  const chat = new Chat({
    userName: "agent-fellow",
    adapters: { slack: adapter },
    state: createMemoryState(),
    concurrency: "concurrent",
    logger,
  })
  return { adapter, chat }
}

export function renderSlackAlert(
  request: NotificationDelivery,
  text: string,
  ackButton: boolean,
) {
  const escaped = text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
  if (
    !ackButton ||
    request.notice.kind !== "alert" ||
    request.notice.branch.kind !== "provisional"
  )
    return { text: escaped }
  return {
    text: escaped,
    blocks: [
      { type: "section", text: { type: "plain_text", text } },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            action_id: ackActionId,
            text: { type: "plain_text", text: "Acknowledge known issue" },
            value: `${request.genesis}/${request.notice.resultId}`,
          },
        ],
      },
    ],
  }
}
