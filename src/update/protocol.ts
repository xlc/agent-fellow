import { z } from "zod"
import { notificationResultSchema } from "../notifications/protocol.ts"
import { idSchema } from "../types.ts"

export const serviceName = "agent-fellow"
export const repository = "xlc/agent-fellow"
export const imageRepository = `ghcr.io/${repository}`
export const imageDigest = /^sha256:[0-9a-f]{64}$/
export const revisionPattern = /^[0-9a-f]{40}$/
export const updateSocket = "/run/agent-fellow-update/updater.sock"
export const updateDirectory = ".agent-fellow-update"

const text = z.string().min(1)
const jobId = z.uuid()
const updateRoute = z.strictObject({
  providerId: idSchema,
  ownerUserId: text.max(512),
  destination: text.max(1024),
})
const requestIdentity = updateRoute.extend({ eventId: text.max(512) })
export type UpdateIdentity = z.output<typeof requestIdentity>

export const updateRequest = z.discriminatedUnion("kind", [
  requestIdentity.extend({ kind: z.literal("request") }),
  z.strictObject({
    kind: z.literal("poll"),
    startup: z
      .strictObject({
        attempt: jobId,
        revision: z.string().regex(revisionPattern),
        status: text.max(3200),
      })
      .optional(),
  }),
  z.strictObject({
    kind: z.literal("finish"),
    job: jobId,
    lease: jobId,
    result: notificationResultSchema,
  }),
])

export const updateReply = z.strictObject({
  status: text.max(300).optional(),
  delivery: updateRoute
    .extend({
      job: jobId,
      lease: jobId,
      text: text.max(3600),
    })
    .optional(),
})

export type UpdateRequest = z.output<typeof updateRequest>
export type UpdateReply = z.output<typeof updateReply>
