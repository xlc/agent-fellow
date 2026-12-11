import { Console } from "node:console"
import { Writable } from "node:stream"
import { z } from "zod"
import {
  deliverChatMessage,
  deliverNotification,
} from "../src/notifications/chat.ts"
import {
  type NotificationResult,
  notificationRequestSchema,
} from "../src/notifications/protocol.ts"

process.umask(0o077)
// SDKs can log HTTP requests and sync events. Reserve stdout for the receipt.
const discard = new Writable({
  write(_data, _encoding, done) {
    done()
  },
})
Object.defineProperty(globalThis, "console", { value: new Console(discard) })
let result: NotificationResult
try {
  const input = await Bun.stdin.json()
  if (Bun.argv[2] === "--plain") {
    const { destination, text } = z
      .strictObject({ destination: z.string(), text: z.string() })
      .parse(input)
    result = await deliverChatMessage(destination, text)
  } else {
    result = await deliverNotification(
      notificationRequestSchema.parse(input),
      Bun.argv[2] === "--ack-button",
    )
  }
} catch {
  result = { status: "unknown" }
}
await Bun.write(Bun.stdout, `${JSON.stringify(result)}\n`)
// Matrix delivery flushes device state before returning. SDK timers can outlive the send.
process.exit(0)
