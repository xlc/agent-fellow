import { once } from "node:events"
import { mkdir, readdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import type { Config } from "../config.ts"
import { createLogger } from "../logger.ts"
import { isCommandOwner } from "../notifications/commands.ts"
import type { NotificationResult } from "../notifications/protocol.ts"
import {
  prepareRelease,
  type ReleaseState,
  readRelease,
  releaseName,
  type UpdateRecipient,
  writeRelease,
} from "./release.ts"
import { buildVersion } from "./version.ts"

export class ReleaseUpdates {
  status?: string
  #request?: UpdateRecipient
  #requested = new EventTarget()

  constructor(
    private readonly directory: string,
    private readonly base: string,
    private readonly revision: string,
  ) {}

  request(recipient: UpdateRecipient) {
    if (this.#request) return "Update already in progress."
    this.#request = recipient
    this.status = "Update requested."
    this.#requested.dispatchEvent(new Event("request"))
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
    const directory = this.directory
    async function report(
      recipient: UpdateRecipient,
      text: string,
      release?: ReleaseState,
    ) {
      if (signal.aborted) return
      const cleared = release && {
        ...release,
        request: undefined,
        retryAt: undefined,
      }
      const { providerId, destination, ownerUserId } = recipient
      const provider = config.chatProviders.find(({ id }) => id === providerId)
      if (!provider || !isCommandOwner(provider, ownerUserId, destination)) {
        if (cleared) writeRelease(directory, cleared)
        return
      }
      let retryAt = release?.retryAt ?? 0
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
        if (cleared) writeRelease(directory, cleared)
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
        if (release) writeRelease(directory, { ...release, retryAt })
      }
    }

    await mkdir(directory, { recursive: true, mode: 0o700 })
    const active = readRelease(directory, this.base)
    if (active?.request && active.revision === this.revision) {
      this.status = "Agent Fellow updated and started."
      await report(active.request, `${this.status}\n${snapshot()}`, active)
    }
    for (const name of await readdir(directory)) {
      if (releaseName.test(name) && name !== active?.directory)
        await rm(join(directory, name), { recursive: true, force: true })
    }

    while (!signal.aborted) {
      const request = this.#request
      if (!request) {
        await once(this.#requested, "request", { signal }).catch(() => {})
        continue
      }
      try {
        this.status = "Preparing the published release."
        const candidate = await prepareRelease(
          directory,
          this.revision,
          AbortSignal.any([signal, AbortSignal.timeout(300_000)]),
        )
        signal.throwIfAborted()
        if (candidate) {
          writeRelease(directory, {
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
  }
}
