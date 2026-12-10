import type { Config } from "../config.ts"
import type { DatabaseConnection } from "../db/connection.ts"
import type { NotificationResult } from "../notifications/protocol.ts"
import {
  claimNotification,
  finishNotification,
  nextNotificationDue,
  recoverNotifications,
} from "./actions.ts"
import { runNotification } from "./scripts.ts"

/** One notification worker. The receipt path wakes it only after a successful commit. */
export class NotificationDispatcher {
  #wake: (() => void) | undefined

  constructor(
    private readonly core: DatabaseConnection,
    private readonly config: Config,
  ) {}

  notify() {
    this.#wake?.()
  }

  async run(signal: AbortSignal) {
    if (signal.aborted) return
    recoverNotifications(this.core, Date.now())
    while (!signal.aborted) {
      const request = claimNotification(this.core, Date.now())
      if (!request) {
        await this.#wait(signal)
        continue
      }
      const route = this.config.notifications.find(
        (n) => n.id === request.notificationId,
      )
      let result: NotificationResult
      if (!route)
        result = {
          status: request.operation === "send" ? "permanent" : "unknown",
        }
      else result = await runNotification(route, request, signal)
      finishNotification(
        this.core,
        request.attemptId,
        result,
        route?.retry,
        Date.now(),
      )
    }
  }

  #wait(signal: AbortSignal): Promise<void> {
    const due = nextNotificationDue(this.core)
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer)
        this.#wake = undefined
        signal.removeEventListener("abort", wake)
        resolve()
      }
      const timer =
        due == null
          ? undefined
          : setTimeout(
              wake,
              Math.max(0, Math.min(2_147_483_647, due - Date.now())),
            )
      this.#wake = wake
      signal.addEventListener("abort", wake, { once: true })
      if (signal.aborted) wake()
    })
  }
}
