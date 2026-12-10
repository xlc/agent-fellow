import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type { ChatProvider, Config } from "../config.ts"
import type { DatabaseConnection } from "../db/connection.ts"
import type { MatrixCommands } from "../notifications/matrix-commands.ts"
import type {
  NotificationRequest,
  NotificationResult,
} from "../notifications/protocol.ts"
import {
  claimNotification,
  finishNotification,
  nextNotificationDue,
  recoverNotifications,
} from "./actions.ts"
import { issueForResult } from "./chat-commands.ts"
import { runBundledNotification, runScriptNotification } from "./scripts.ts"

const entry = fileURLToPath(new URL("../../scripts/notify.ts", import.meta.url))
const limits = { timeoutMs: 30_000, maxOutputBytes: 64 * 1024 }

function builtInEnvironment(
  provider: Exclude<ChatProvider, { kind: "script" }>,
  dataDirectory: string,
): Record<string, string> | undefined {
  if (provider.kind === "matrix") {
    const token = process.env[provider.accessTokenEnv]
    if (token)
      return {
        MATRIX_ACCESS_TOKEN: token,
        MATRIX_BASE_URL: provider.baseUrl,
        MATRIX_STATE_DIR:
          provider.stateDirectory ?? join(dataDirectory, "matrix"),
      }
  } else {
    const token = process.env[provider.botTokenEnv]
    if (token)
      return provider.kind === "slack"
        ? { SLACK_BOT_TOKEN: token }
        : { TELEGRAM_BOT_TOKEN: token }
  }
}

/** One notification worker. The receipt path wakes it only after a successful commit. */
export class NotificationDispatcher {
  #wake: (() => void) | undefined

  constructor(
    private readonly core: DatabaseConnection,
    private readonly config: Config,
    private readonly matrix = new Map<string, MatrixCommands>(),
  ) {}

  notify() {
    this.#wake?.()
  }

  async run(signal: AbortSignal) {
    if (signal.aborted) return
    recoverNotifications(this.core, Date.now())
    while (!signal.aborted) {
      const claimed = claimNotification(this.core, Date.now())
      if (!claimed) {
        await this.#wait(signal)
        continue
      }
      const { request, providerId } = claimed
      const route = this.config.notifications.find(
        (n) => n.id === request.notificationId,
      )
      const provider = this.config.chatProviders.find(
        ({ id }) => id === providerId,
      )
      const result = await this.#deliver(provider, request, signal)
      finishNotification(
        this.core,
        request.attemptId,
        result,
        route?.retry,
        Date.now(),
      )
    }
  }

  async #deliver(
    provider: ChatProvider | undefined,
    request: NotificationRequest,
    signal: AbortSignal,
  ): Promise<NotificationResult> {
    const unavailable = {
      status: request.operation === "send" ? "permanent" : "unknown",
    } as const
    if (!provider) return unavailable
    if (provider.kind === "script")
      return runScriptNotification(provider, request, signal)
    if (request.operation === "reconcile") return { status: "unknown" }
    // A provider ID is bound to its original account and kind.
    if (!request.destination.startsWith(`${provider.kind}:`)) return unavailable
    const { notice } = request
    const commands = provider.commands
    let includeAck = false
    if (
      commands &&
      notice.kind === "alert" &&
      notice.branch.kind === "provisional"
    ) {
      const channel = request.destination.slice(provider.kind.length + 1)
      if (
        channel &&
        commands.channelIds.includes(channel) &&
        issueForResult(this.core, this.config, request.genesis, notice.resultId)
      )
        includeAck = true
    }
    const matrix = this.matrix.get(provider.id)
    if (matrix) return matrix.deliver(request, includeAck, signal)
    const env = builtInEnvironment(provider, this.config.dataDirectory)
    if (!env) return unavailable
    const argv = [process.execPath, "--no-env-file", entry]
    if (includeAck) argv.push("--ack-button")
    return runBundledNotification(
      { argv, cwd: this.config.dataDirectory, env },
      limits,
      request,
      signal,
    )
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
