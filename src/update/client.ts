import { setTimeout as sleep } from "node:timers/promises"
import type { Config } from "../config.ts"
import { createLogger } from "../logger.ts"
import { isCommandOwner } from "../notifications/commands.ts"
import type { NotificationResult } from "../notifications/protocol.ts"
import {
  type UpdateIdentity,
  type UpdateRequest,
  updateReply,
} from "./protocol.ts"
import { buildRevision } from "./version.ts"

export class UpdateClient {
  status?: string

  constructor(
    private readonly socket: string,
    private readonly attempt: string | undefined,
    private readonly signal: AbortSignal,
  ) {}

  async #send(request: UpdateRequest) {
    const response = await fetch("http://localhost/update", {
      unix: this.socket,
      method: "POST",
      body: JSON.stringify(request),
      headers: { "content-type": "application/json" },
      signal: AbortSignal.any([this.signal, AbortSignal.timeout(1000)]),
    })
    if (!response.ok) throw new Error("Host updater rejected the request")
    return updateReply.parse(await response.json())
  }

  async request(identity: UpdateIdentity) {
    try {
      const { status } = await this.#send({ ...identity, kind: "request" })
      return status
    } catch {
      return "The host updater did not confirm the request. Check status before retrying."
    }
  }

  async run(
    config: Config,
    snapshot: () => string,
    send: (
      providerId: string,
      destination: string,
      text: string,
    ) => Promise<NotificationResult>,
  ) {
    const log = createLogger()
    const poll: UpdateRequest = {
      kind: "poll",
      startup:
        this.attempt && buildRevision
          ? {
              attempt: this.attempt,
              revision: buildRevision,
              status: snapshot(),
            }
          : undefined,
    }
    let unavailable = false
    let receipt: Extract<UpdateRequest, { kind: "finish" }> | undefined
    while (!this.signal.aborted) {
      try {
        const { delivery, status } = await this.#send(receipt ?? poll)
        unavailable = false
        if (receipt) {
          receipt = undefined
          continue
        }
        this.status = status
        if (delivery) {
          const { providerId, ownerUserId, destination, text, job, lease } =
            delivery
          const provider = config.chatProviders.find(
            ({ id }) => id === providerId,
          )
          const result =
            provider && isCommandOwner(provider, ownerUserId, destination)
              ? await send(providerId, destination, text).catch(() => ({
                  status: "unknown" as const,
                }))
              : { status: "permanent" as const }
          receipt = { kind: "finish", job, lease, result }
          continue
        }
      } catch {
        if (!unavailable && !this.signal.aborted)
          log.warn("Could not contact the host updater")
        unavailable = true
      }
      await sleep(2000, undefined, { signal: this.signal }).catch(() => {})
    }
  }
}
