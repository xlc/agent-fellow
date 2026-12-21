import { mkdir, readdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import type { Config } from "../config.ts"
import { createLogger } from "../logger.ts"
import { isCommandOwner } from "../notifications/commands.ts"
import type { NotificationResult } from "../notifications/protocol.ts"
import {
  prepareRelease,
  readRelease,
  releaseName,
  type UpdateIdentity,
  writeRelease,
} from "./release.ts"
import { buildVersion } from "./version.ts"

export class ReleaseUpdates {
  status?: string
  #request?: UpdateIdentity

  constructor(
    private readonly directory: string,
    private readonly base: string,
    private readonly revision: string,
  ) {}

  request(identity: UpdateIdentity) {
    if (this.#request) return "Update already in progress."
    this.#request = identity
    this.status = "Update requested."
    return this.status
  }

  async run(
    config: Config,
    snapshot: () => string,
    send: (
      providerId: string,
      destination: string,
      text: string,
    ) => Promise<NotificationResult>,
    restart: () => void,
    signal: AbortSignal,
  ) {
    const log = createLogger()
    async function report(
      identity: UpdateIdentity,
      text: string,
      saveRetry?: (retryAt?: number) => void,
      retryAt = 0,
    ) {
      if (signal.aborted) return
      const { providerId, destination, ownerUserId } = identity
      const provider = config.chatProviders.find(({ id }) => id === providerId)
      if (!provider || !isCommandOwner(provider, ownerUserId, destination)) {
        saveRetry?.()
        return
      }
      for (let attempt = 0; attempt < 3 && !signal.aborted; attempt++) {
        let remaining = retryAt - Date.now()
        while (remaining > 0 && !signal.aborted) {
          await sleep(Math.min(remaining, 2_147_483_647), undefined, {
            signal,
          }).catch(() => {})
          remaining = retryAt - Date.now()
        }
        if (signal.aborted) return
        // Claim the message before each send so an uncertain receipt cannot cause a duplicate.
        saveRetry?.()
        const result = await send(providerId, destination, text).catch(() => ({
          status: "unknown" as const,
        }))
        if (result.status === "delivered") return
        if (result.status !== "retryable" || attempt === 2) {
          log.warn(
            { providerId, outcome: result.status },
            "Could not confirm update message delivery",
          )
          return
        }
        retryAt = Math.min(
          Number.MAX_SAFE_INTEGER,
          Date.now() + Math.max(2000, result.retryAfterMs ?? 0),
        )
        saveRetry?.(retryAt)
      }
    }

    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    const active = readRelease(this.directory, this.base)
    if (active?.request && active.revision === this.revision) {
      this.status = "Agent Fellow updated and started."
      await report(
        active.request,
        `${this.status}\n${snapshot()}`,
        (retryAt) =>
          writeRelease(this.directory, {
            ...active,
            request: retryAt === undefined ? undefined : active.request,
            retryAt,
          }),
        active.retryAt,
      )
    }
    for (const name of await readdir(this.directory)) {
      if (releaseName.test(name) && name !== active?.directory)
        await rm(join(this.directory, name), { recursive: true, force: true })
    }

    while (!signal.aborted) {
      const request = this.#request
      if (request) {
        try {
          this.status = "Preparing the published release."
          const candidate = await prepareRelease(
            this.directory,
            this.revision,
            AbortSignal.any([signal, AbortSignal.timeout(300_000)]),
          )
          signal.throwIfAborted()
          if (candidate) {
            writeRelease(this.directory, {
              ...candidate,
              base: this.base,
              request,
            })
            log.info(
              { revision: candidate.revision },
              "Restarting Agent Fellow into the verified release",
            )
            restart()
            return
          }
          this.status = `Already running the published release · ${buildVersion}`
        } catch (error) {
          if (signal.aborted) return
          this.status =
            "Update failed. Agent Fellow is still running. Check the service logs."
          log.error(
            { error: error instanceof Error ? error.message : String(error) },
            "Could not prepare update",
          )
        }
        await report(request, this.status)
        this.#request = undefined
      }
      await sleep(1000, undefined, { signal }).catch(() => {})
    }
  }
}
