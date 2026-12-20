import { once } from "node:events"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import {
  type Config,
  type MatrixProvider,
  matrixStateDirectory,
} from "../config.ts"
import { createLogger } from "../logger.ts"
import {
  type CommandHandler,
  type CommandProvider,
  credential,
} from "./commands.ts"
import { matrixRoom } from "./destinations.ts"
import {
  type MatrixRequest,
  type MatrixResponse,
  matrixUnavailableExitCode,
} from "./matrix-ipc.ts"
import { renderNotification } from "./message.ts"
import {
  type NotificationInput,
  type NotificationResult,
  notificationResultSchema,
} from "./protocol.ts"

const entry = fileURLToPath(new URL("./matrix-worker.ts", import.meta.url))

type MatrixSession = {
  child: Bun.Subprocess
  receipts: EventTarget
  closed: AbortController
}

export class MatrixCommands {
  #session?: MatrixSession
  #startup = new EventTarget()
  #unavailable = false

  constructor(
    private readonly config: Config,
    private readonly provider: CommandProvider<MatrixProvider>,
    private readonly execute: CommandHandler,
  ) {}

  async run(signal: AbortSignal) {
    const { id, baseUrl, accessTokenEnv } = this.provider
    const { channelIds } = this.provider.commands
    const log = createLogger().child({ provider: id })
    const env = {
      MATRIX_BASE_URL: baseUrl,
      MATRIX_ACCESS_TOKEN: credential(accessTokenEnv, id),
      MATRIX_STATE_DIR: matrixStateDirectory(this.config, this.provider),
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
            this.#session = {
              child: source,
              receipts: new EventTarget(),
              closed: new AbortController(),
            }
            this.#startup.dispatchEvent(new Event("settled"))
          } else if (message.kind === "receipt") {
            const session = this.#session
            if (session?.child === source)
              session.receipts.dispatchEvent(
                new CustomEvent(message.attemptId, { detail: message.result }),
              )
          } else if (message.kind === "command" && !signal.aborted) {
            const room = matrixRoom(message.event.destination)
            if (!room) return
            try {
              const reply = (text: string): MatrixRequest => ({
                kind: "reply",
                room,
                text,
              })
              // Future watch updates follow the active worker across reconnects.
              const text = this.execute(
                this.provider,
                message.event,
                (update) => this.#session?.child.send(reply(update)),
              )
              if (typeof text === "string") source.send(reply(text))
              else if (text) {
                void text
                  .then((value) => {
                    if (
                      value &&
                      !signal.aborted &&
                      this.#session?.child === source
                    )
                      source.send(reply(value))
                  })
                  .catch(() => log.warn("Matrix command processing failed"))
              }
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
      this.#closeSession(child)
      if (signal.aborted) return
      if (code === matrixUnavailableExitCode) {
        this.#unavailable = true
        this.#startup.dispatchEvent(new Event("settled"))
        log.error("Matrix device authentication failed")
        return
      }
      log.warn("Matrix command session ended. Reconnecting.")
      await reconnect()
    }
  }

  #closeSession(child: Bun.Subprocess) {
    const session = this.#session
    if (session?.child !== child) return
    this.#session = undefined
    session.closed.abort()
  }

  async deliver(
    request: NotificationInput,
    includeAck: boolean,
    signal: AbortSignal,
  ): Promise<NotificationResult> {
    if ("text" in request)
      return this.#deliverText(
        request.destination,
        crypto.randomUUID(),
        request.text,
        signal,
      )
    if (request.operation === "reconcile") return { status: "unknown" }
    const text =
      renderNotification(request) +
      (includeAck
        ? `\nReact with ✅ or send !fellow ack-alert ${request.deliveryId}`
        : "")
    return this.#deliverText(
      request.destination,
      request.attemptId,
      text,
      signal,
    )
  }

  async #deliverText(
    destination: string,
    attemptId: string,
    text: string,
    signal: AbortSignal,
  ): Promise<NotificationResult> {
    const room = matrixRoom(destination)
    if (!room) return { status: "permanent" }
    signal.throwIfAborted()
    const deadline = AbortSignal.timeout(30_000)
    const stopped = AbortSignal.any([signal, deadline])
    if (!this.#session && !this.#unavailable) {
      try {
        await once(this.#startup, "settled", { signal: stopped })
      } catch {
        return { status: "retryable" }
      }
    }
    if (this.#unavailable) return { status: "permanent" }
    const session = this.#session
    if (!session || stopped.aborted) return { status: "retryable" }

    const { child } = session
    try {
      child.send({
        kind: "send",
        attemptId,
        room,
        text,
      } satisfies MatrixRequest)
      const [receipt] = await once(session.receipts, attemptId, {
        signal: AbortSignal.any([stopped, session.closed.signal]),
      })
      const result = notificationResultSchema.safeParse(receipt.detail)
      return result.success ? result.data : { status: "unknown" }
    } catch {
      if (deadline.aborted) {
        this.#closeSession(child)
        child.kill("SIGKILL")
      }
      return { status: "unknown" }
    }
  }
}
