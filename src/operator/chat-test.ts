import { SQLiteError } from "bun:sqlite"
import { join } from "node:path"
import type { Config } from "../config.ts"
import { matrixRoom, slackChannel } from "../notifications/destinations.ts"
import { openMatrix } from "../notifications/matrix.ts"
import { slackClient } from "../notifications/slack.ts"

export async function testChatRoute(config: Config, id: string) {
  const route = config.notifications.find(
    (notification) => notification.id === id,
  )
  const provider = config.chatProviders.find(
    ({ id }) => id === route?.providerId,
  )
  if (!route || !provider || provider.kind === "script")
    throw new Error(
      "Select a configured Slack, Telegram, or Matrix notification route.",
    )
  const key =
    provider.kind === "matrix" ? provider.accessTokenEnv : provider.botTokenEnv
  const token = process.env[key]
  if (!token) throw new Error(`Set ${key} in the service environment first.`)
  const text = "agent-fellow setup test. This confirms the notification route."
  try {
    if (provider.kind === "slack") {
      const channel = slackChannel(route.destination)
      if (!channel) throw new Error("Invalid Slack destination")
      await slackClient(token).chat.postMessage({ channel, text })
    } else if (provider.kind === "telegram") {
      const { createTelegramAdapter } = await import("@chat-adapter/telegram")
      const { ConsoleLogger } = await import("chat")
      const adapter = createTelegramAdapter({
        botToken: token,
        logger: new ConsoleLogger("silent"),
      })
      await adapter.postChannelMessage(route.destination, { raw: text })
    } else {
      const room = matrixRoom(route.destination)
      if (!room) throw new Error("Invalid Matrix destination")
      const session = await openMatrix(
        {
          accessToken: token,
          baseUrl: provider.baseUrl,
          stateDirectory:
            provider.stateDirectory ?? join(config.dataDirectory, "matrix"),
        },
        [room],
      )
      if (!session) throw new Error("Matrix device is unavailable")
      try {
        const result = await session.send(room, text)
        if (result.status !== "delivered")
          throw new Error("Matrix did not accept the message")
      } finally {
        await session.close()
      }
    }
  } catch (error) {
    if (
      provider.kind === "matrix" &&
      error instanceof SQLiteError &&
      error.code === "SQLITE_BUSY"
    )
      throw new Error(
        "The Matrix device is in use. Stop agent-fellow and run the test in a one-off Compose container.",
      )
    throw new Error(
      `Could not confirm delivery to ${id}. Check the provider credentials, destination, and bot membership before retrying.`,
    )
  }
}
