import { Console } from "node:console"
import { Writable } from "node:stream"
import {
  deliverChatMessage,
  deliverNotification,
} from "../src/notifications/chat.ts"
import {
  type NotificationResult,
  notificationInputSchema,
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
  const input = notificationInputSchema.parse(await Bun.stdin.json())
  result =
    "text" in input
      ? await deliverChatMessage(input.destination, input.text)
      : await deliverNotification(input, Bun.argv[2] === "--ack-button")
} catch {
  result = { status: "unknown" }
}
await Bun.write(Bun.stdout, `${JSON.stringify(result)}\n`)
// Matrix delivery flushes device state before returning. SDK timers can outlive the send.
process.exit(0)
