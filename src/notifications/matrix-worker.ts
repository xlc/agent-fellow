import { once } from "node:events"
import type { Author } from "chat"
import { MatrixEvent } from "matrix-js-sdk"
import { parseChatCommand } from "../core/chat-commands.ts"
import { commandEvent } from "./commands.ts"
import { matrixFailure, matrixSettings, openMatrix } from "./matrix.ts"
import {
  type MatrixRequest,
  type MatrixResponse,
  matrixUnavailableExitCode,
} from "./matrix-ipc.ts"

process.umask(0o077)
const stop = new AbortController()
const shutdown = () => stop.abort()
process.once("SIGTERM", shutdown)
process.once("disconnect", shutdown)

function send(message: MatrixResponse) {
  if (process.connected && !stop.signal.aborted) process.send?.(message)
}

try {
  const settings = matrixSettings()
  if (!settings) process.exit(matrixUnavailableExitCode)
  const session = await openMatrix(
    settings,
    Bun.argv.slice(2),
    (chat, canUse, botUserId) => {
      async function handle(
        raw: unknown,
        author: Author,
        command: Parameters<typeof commandEvent>[3],
        reaction = false,
      ) {
        if (!(raw instanceof MatrixEvent) || (!reaction && !raw.isEncrypted()))
          return
        const room = raw.getRoomId()
        const id = raw.getId()
        if (!room || !id || !(await canUse(room))) return
        const event = commandEvent(`matrix:${room}`, author, id, command)
        if (event) send({ kind: "command", event })
      }
      // The SDK's named slash registration prepends "/", but Matrix uses "!".
      chat.onSlashCommand((event) => {
        if (event.command === "!fellow")
          return handle(event.raw, event.user, parseChatCommand(event.text))
      })
      chat.onNewMention((_thread, message) => {
        const [, name, text] = /^(\S+?)[:,]?\s+(.+)$/su.exec(message.text) ?? []
        if (!text || !(message.raw instanceof MatrixEvent)) return
        const mentioned = message.raw.getContent()["m.mentions"]?.user_ids
        const localName = botUserId.split(":")[0]
        if (
          name !== botUserId &&
          !(
            name === localName &&
            Array.isArray(mentioned) &&
            mentioned.includes(botUserId)
          )
        )
          return
        return handle(message.raw, message.author, parseChatCommand(text))
      })
      chat.onReaction((event) => {
        if (!event.added || event.rawEmoji !== "✅") return
        return handle(
          event.raw,
          event.user,
          { kind: "ack-message", messageId: event.messageId },
          true,
        )
      })
    },
  )
  if (!session) process.exit(matrixUnavailableExitCode)
  try {
    if (!stop.signal.aborted) {
      process.on("message", async (message: MatrixRequest) => {
        if (stop.signal.aborted) return
        const result = await session.send(message.room, message.text)
        if (message.kind === "send")
          send({ kind: "receipt", attemptId: message.attemptId, result })
      })
      send({ kind: "ready" })
      await once(stop.signal, "abort")
    }
  } finally {
    await session.close()
  }
  process.exit(0)
} catch (error) {
  process.exit(
    matrixFailure(error).status === "permanent" ? matrixUnavailableExitCode : 1,
  )
}
