import {
  type ChatProvider,
  type Config,
  matrixStateDirectory,
} from "../config.ts"
import type { DatabaseConnection } from "../db/connection.ts"
import type { MatrixCommands } from "../notifications/matrix-commands.ts"
import type {
  NotificationInput,
  NotificationResult,
} from "../notifications/protocol.ts"
import type { Hex } from "../types.ts"
import {
  claimNotification,
  finishNotification,
  nextNotificationDue,
  recoverNotifications,
} from "./actions.ts"
import { issueForResult } from "./chat-commands.ts"
import { eventRoutes } from "./event-notices.ts"
import { runBundledNotification, runScriptNotification } from "./scripts.ts"

function bundledEnvironment(
  provider: Exclude<ChatProvider, { kind: "script" }>,
  config: Config,
): Record<string, string> | undefined {
  const token =
    process.env[
      provider.kind === "matrix"
        ? provider.accessTokenEnv
        : provider.botTokenEnv
    ]
  if (!token) return

  return provider.kind === "matrix"
    ? {
        MATRIX_ACCESS_TOKEN: token,
        MATRIX_BASE_URL: provider.baseUrl,
        MATRIX_STATE_DIR: matrixStateDirectory(config, provider),
      }
    : {
        [provider.kind === "slack" ? "SLACK_BOT_TOKEN" : "TELEGRAM_BOT_TOKEN"]:
          token,
      }
}

/** One notification worker. The receipt path wakes it only after a successful commit. */
export class NotificationDispatcher {
  #wake: (() => void) | undefined
  #delivering = false
  readonly #eventRoutes

  constructor(
    private readonly core: DatabaseConnection,
    private readonly config: Config,
    private readonly matrix = new Map<string, MatrixCommands>(),
    private readonly blockedMonitors: readonly Hex[] = [],
    private readonly eventsReady: (genesis: Hex) => boolean = () => false,
  ) {
    this.#eventRoutes = config.chains
      .filter(({ monitor }) => monitor)
      .map((chain) => eventRoutes(config, chain))
  }

  notify() {
    this.#wake?.()
  }

  async sendLog(
    notificationId: string,
    text: string,
    signal: AbortSignal,
  ): Promise<boolean | undefined> {
    const due = this.#nextDue()
    if (this.#delivering || (due != null && due <= Date.now())) return
    const route = this.config.notifications.find(
      ({ id }) => id === notificationId,
    )
    if (!route) return false
    const result = await this.sendText(
      route.providerId,
      route.destination,
      text,
      signal,
    )
    return result.status === "delivered"
  }

  sendText(
    providerId: string,
    destination: string,
    text: string,
    signal: AbortSignal,
  ) {
    return this.#deliver(providerId, { destination, text }, signal)
  }

  async run(signal: AbortSignal) {
    if (signal.aborted) return
    recoverNotifications(this.core, Date.now())
    while (!signal.aborted) {
      const claimed = claimNotification(this.core, Date.now(), {
        ...this.#deliveryScope(),
        knownIssues: this.config.knownIssues,
      })
      if (!claimed) {
        await this.#wait(signal)
        continue
      }
      const { request, providerId } = claimed
      const route = this.config.notifications.find(
        (n) => n.id === request.notificationId,
      )
      this.#delivering = true
      try {
        const result = await this.#deliver(providerId, request, signal)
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
    providerId: string | null,
    request: NotificationInput,
    signal: AbortSignal,
  ): Promise<NotificationResult> {
    const provider = this.config.chatProviders.find(
      ({ id }) => id === providerId,
    )
    if (provider?.kind === "script")
      return runScriptNotification(provider, request, signal)
    if ("operation" in request && request.operation === "reconcile")
      return { status: "unknown" }
    if (!provider) return { status: "permanent" }
    // A provider ID is bound to its original account and kind.
    const prefix = `${provider.kind}:`
    const { destination } = request
    if (!destination.startsWith(prefix)) return { status: "permanent" }
    const channel = destination.slice(prefix.length)
    const includeAck =
      "notice" in request &&
      request.notice.kind === "alert" &&
      request.notice.branch.kind === "provisional" &&
      provider.commands?.channelIds.includes(channel) === true &&
      issueForResult(
        this.core,
        this.config,
        request.genesis,
        request.notice.resultId,
      ) !== undefined
    const matrix = this.matrix.get(provider.id)
    if (matrix) return matrix.deliver(request, includeAck, signal)
    const env = bundledEnvironment(provider, this.config)
    if (!env) return { status: "permanent" }
    return runBundledNotification(
      { cwd: this.config.dataDirectory, env },
      request,
      includeAck,
      signal,
    )
  }

  #wait(signal: AbortSignal): Promise<void> {
    const due = this.#nextDue()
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

  #nextDue() {
    return nextNotificationDue(this.core, this.#deliveryScope())
  }

  #deliveryScope() {
    return {
      blockedMonitors: this.blockedMonitors,
      eventDelivery: this.#eventRoutes.filter(({ genesis }) =>
        this.eventsReady(genesis),
      ),
    }
  }
}
