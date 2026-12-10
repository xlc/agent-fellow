import { once } from "node:events"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import type { Config, MatrixProvider } from "../config.ts"
import type { DatabaseConnection } from "../db/connection.ts"
import { createLogger } from "../logger.ts"
import { commandHandler, credential } from "./commands.ts"
import { matrixRoom } from "./destinations.ts"
import {
  type MatrixRequest,
  type MatrixResponse,
  matrixUnavailableExitCode,
} from "./matrix-ipc.ts"
import { renderNotification } from "./message.ts"
import {
  type NotificationRequest,
  type NotificationResult,
  notificationResultSchema,
} from "./protocol.ts"

const entry = fileURLToPath(new URL("./matrix-worker.ts", import.meta.url))

export class MatrixCommands {
  #child?: Bun.Subprocess
  #ready = new EventTarget()
  #unavailable = false
  #pending?: {
    attemptId: string
    resolve: (result: NotificationResult) => void
  }

  constructor(
    private readonly core: DatabaseConnection,
    private readonly config: Config,
    private readonly provider: MatrixProvider,
    private readonly commands: NonNullable<MatrixProvider["commands"]>,
  ) {}

  async run(signal: AbortSignal) {
    const { id, baseUrl, accessTokenEnv, stateDirectory } = this.provider
    const { channelIds, ownerUserIds } = this.commands
    const log = createLogger().child({ provider: id })
    const execute = commandHandler(
      this.core,
      this.config,
      id,
      channelIds.map((room) => `matrix:${room}`),
      ownerUserIds,
    )
    const env = {
      MATRIX_BASE_URL: baseUrl,
      MATRIX_ACCESS_TOKEN: credential(accessTokenEnv, id),
      MATRIX_STATE_DIR:
        stateDirectory ?? join(this.config.dataDirectory, "matrix"),
    }
    const reconnect = () => sleep(2000, undefined, { signal }).catch(() => {})
    const spawn = () =>
      Bun.spawn([process.execPath, "--no-env-file", entry, ...channelIds], {
        env,
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
        ipc: (message: MatrixResponse, source) => {
          if (message.kind === "ready") {
            if (signal.aborted) return
            this.#child = source
            this.#ready.dispatchEvent(new Event("ready"))
          } else if (message.kind === "receipt") {
            if (this.#pending?.attemptId === message.attemptId) {
              const parsed = notificationResultSchema.safeParse(message.result)
              this.#pending.resolve(
                parsed.success ? parsed.data : { status: "unknown" },
              )
            }
          } else if (message.kind === "command" && !signal.aborted) {
            const room = matrixRoom(message.event.destination)
            if (!room) return
            try {
              const text = execute(message.event)
              if (text)
                source.send({
                  kind: "reply",
                  room,
                  text,
                } satisfies MatrixRequest)
            } catch {
              log.warn("Matrix command processing failed")
            }
          }
        },
      })
    while (!signal.aborted) {
      let child: Bun.Subprocess
      try {
        child = spawn()
      } catch {
        log.warn("Matrix command session could not start. Reconnecting.")
        await reconnect()
        continue
      }
      let deadline: ReturnType<typeof setTimeout> | undefined
      const stop = () => {
        child.kill("SIGTERM")
        deadline = setTimeout(() => child.kill("SIGKILL"), 5000)
      }
      signal.addEventListener("abort", stop, { once: true })
      if (signal.aborted) stop()
      const code = await child.exited
      signal.removeEventListener("abort", stop)
      clearTimeout(deadline)
      this.#markUnavailable(child)
      this.#pending?.resolve({ status: "unknown" })
      if (signal.aborted) return
      if (code === matrixUnavailableExitCode) {
        this.#unavailable = true
        this.#ready.dispatchEvent(new Event("ready"))
        log.error("Matrix device authentication failed")
        return
      }
      log.warn("Matrix command session ended. Reconnecting.")
      await reconnect()
    }
  }

  #markUnavailable(child: Bun.Subprocess) {
    if (this.#child !== child) return
    this.#child = undefined
  }

  async deliver(
    request: NotificationRequest,
    includeAck: boolean,
    signal: AbortSignal,
  ): Promise<NotificationResult> {
    if (request.operation === "reconcile") return { status: "unknown" }
    const room = matrixRoom(request.destination)
    if (!room) return { status: "permanent" }
    signal.throwIfAborted()
    const deadline = AbortSignal.timeout(30_000)
    const stopped = AbortSignal.any([signal, deadline])
    if (!this.#child && !this.#unavailable) {
      try {
        await once(this.#ready, "ready", { signal: stopped })
      } catch {
        return { status: "retryable" }
      }
    }
    if (this.#unavailable) return { status: "permanent" }
    const child = this.#child
    if (!child || stopped.aborted || this.#pending)
      return { status: "retryable" }

    const text =
      renderNotification(request) +
      (includeAck
        ? `\nReact with ✅ or send !fellow ack-alert ${request.deliveryId}`
        : "")
    const { attemptId } = request
    const { promise, resolve } = Promise.withResolvers<NotificationResult>()
    this.#pending = { attemptId, resolve }
    const stop = () => {
      if (deadline.aborted) {
        this.#markUnavailable(child)
        child.kill("SIGKILL")
      }
      resolve({ status: "unknown" })
    }
    stopped.addEventListener("abort", stop, { once: true })
    try {
      child.send({
        kind: "send",
        attemptId,
        room,
        text,
      } satisfies MatrixRequest)
      return await promise
    } catch {
      return { status: "unknown" }
    } finally {
      stopped.removeEventListener("abort", stop)
      this.#pending = undefined
    }
  }
}
