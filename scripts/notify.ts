import { deliverNotification } from "../src/notifications/chat.ts"
import { notificationRequestSchema } from "../src/notifications/protocol.ts"

try {
  const request = notificationRequestSchema.parse(await Bun.stdin.json())
  console.log(JSON.stringify(await deliverNotification(request)))
} catch {
  console.log(JSON.stringify({ status: "unknown" }))
}
