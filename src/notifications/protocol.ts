import { z } from "zod"
import { blockIdentitySchema, hashSchema, idSchema } from "../types.ts"

const receipt = z.strictObject({ messageId: z.string().min(1) })
const branch = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("provisional") }),
  z.strictObject({
    kind: z.literal("orphaned"),
    replacement: blockIdentitySchema,
  }),
])
const notice = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("alert"),
    resultId: idSchema,
    block: blockIdentitySchema,
    status: z.enum(["warning", "error"]),
    isRepeated: z.boolean(),
    message: z.string(),
    branch,
  }),
  z.strictObject({
    kind: z.literal("correction"),
    resultId: idSchema,
    block: blockIdentitySchema,
    originalDeliveryId: idSchema,
    originalReceipt: receipt.optional(),
    replacement: blockIdentitySchema,
  }),
])

export const notificationDeliverySchema = z.strictObject({
  version: z.literal(1),
  deliveryId: idSchema,
  notificationId: idSchema,
  destination: z.string().min(1),
  genesis: hashSchema,
  label: z.string().min(1),
  checkId: idSchema,
  revision: idSchema,
  incidentId: idSchema,
  notice,
})
export const notificationRequestSchema = z.discriminatedUnion("operation", [
  notificationDeliverySchema.extend({
    operation: z.literal("send"),
    attemptId: idSchema,
  }),
  notificationDeliverySchema.extend({
    attemptId: idSchema,
    operation: z.literal("reconcile"),
    sendAttemptId: idSchema,
  }),
])
export const notificationResultSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("delivered"),
    receipt: receipt.optional(),
  }),
  z.strictObject({
    status: z.literal("retryable"),
    retryAfterMs: z.int().nonnegative().optional(),
  }),
  z.strictObject({ status: z.literal("permanent") }),
  z.strictObject({ status: z.literal("unknown") }),
])

export type NotificationDelivery = z.output<typeof notificationDeliverySchema>
export type NotificationRequest = z.output<typeof notificationRequestSchema>
export type NotificationResult = z.output<typeof notificationResultSchema>

export function reconcileRequest(
  send: Extract<NotificationRequest, { operation: "send" }>,
  attemptId: string,
): NotificationRequest {
  return {
    ...send,
    operation: "reconcile",
    sendAttemptId: send.attemptId,
    attemptId,
  }
}

export function acceptedMessage(messageId?: string): NotificationResult {
  return messageId
    ? { status: "delivered", receipt: { messageId } }
    : { status: "unknown" }
}

export function rateLimited(delayMs: number): NotificationResult {
  return Number.isSafeInteger(delayMs) && delayMs > 0
    ? { status: "retryable", retryAfterMs: delayMs }
    : { status: "retryable" }
}
