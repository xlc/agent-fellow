import { fileURLToPath } from "node:url"
import {
  type ChatProvider,
  type Config,
  matrixStateDirectory,
} from "../config.ts"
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
import {
  runBundledNotification,
  runPlainNotification,
  runScriptNotification,
  runScriptText,
} from "./scripts.ts"

const entry = fileURLToPath(new URL("../../scripts/notify.ts", import.meta.url))
const limits = { timeoutMs: 30_000, maxOutputBytes: 64 * 1024 }

function builtInEnvironment(
  provider: Exclude<ChatProvider, { kind: "script" }>,
  config: Config,
): Record<string, string> | undefined {
  if (provider.kind === "matrix") {
    const token = process.env[provider.accessTokenEnv]
    if (token)
      return {
        MATRIX_ACCESS_TOKEN: token,
        MATRIX_BASE_URL: provider.baseUrl,
        MATRIX_STATE_DIR: matrixStateDirectory(config, provider),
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
  #delivering = false

  constructor(
    private readonly core: DatabaseConnection,
    private readonly config: Config,
    private readonly matrix = new Map<string, MatrixCommands>(),
  ) {}

  notify() {
    this.#wake?.()
  }

  async sendLog(
    notificationId: string,
    text: string,
    signal: AbortSignal,
  ): Promise<boolean | undefined> {
    const due = nextNotificationDue(this.core)
    if (this.#delivering || (due != null && due <= Date.now())) return
    const route = this.config.notifications.find(
      ({ id }) => id === notificationId,
    )
    const provider = this.config.chatProviders.find(
      ({ id }) => id === route?.providerId,
    )
    if (!route || !provider) return false
    const { destination } = route
    if (provider.kind === "script")
      return (
        (await runScriptText(provider, destination, text, signal)).status ===
        "delivered"
      )
    const matrix = this.matrix.get(provider.id)
    if (matrix)
      return (
        (
          await matrix.deliverText(
            destination,
            crypto.randomUUID(),
            text,
            signal,
          )
        ).status === "delivered"
      )
    const env = builtInEnvironment(provider, this.config)
    if (!env) return false
    const argv = [process.execPath, "--no-env-file", entry, "--plain"]
    const result = await runPlainNotification(
      { argv, cwd: this.config.dataDirectory, env },
      { ...limits, timeoutMs: 5000 },
      destination,
      text,
      signal,
    )
    return result.status === "delivered"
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
      this.#delivering = true
      try {
        const result = await this.#deliver(provider, request, signal)
        finishNotification(
          this.core,
          request.attemptId,
          result,
          route?.retry,
          Date.now(),
        )
      } finally {
        this.#delivering = false
      }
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
    const env = builtInEnvironment(provider, this.config)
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
