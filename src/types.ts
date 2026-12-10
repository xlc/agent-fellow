import { z } from "zod"

export type Hex = `0x${string}`

export const hashSchema = z
  .custom<Hex>(
    (value) => typeof value === "string" && /^0x[0-9a-f]{64}$/i.test(value),
  )
  .transform((hex): Hex => `0x${hex.slice(2).toLowerCase()}`)

export const idSchema = z.string().regex(/^[\w:.-]{1,128}$/)

export const jsonValueSchema = z.json()
export type JsonValue = z.output<typeof jsonValueSchema>

export const blockIdentitySchema = z.strictObject({
  hash: hashSchema,
  number: z.int().nonnegative(),
})

export const checkResultSchema = z.strictObject({
  status: z.enum(["ok", "warning", "error"]),
  message: z.string(),
  details: jsonValueSchema.optional(),
})

export const checkOutcomeSchema = z.discriminatedUnion("kind", [
  checkResultSchema.extend({ kind: z.literal("evaluated") }),
  z.strictObject({
    kind: z.literal("deferred"),
    migrationId: idSchema,
    reason: z.string(),
  }),
  z.strictObject({ kind: z.literal("unsupported"), reason: z.string() }),
  z.strictObject({ kind: z.literal("execution-error"), message: z.string() }),
])

export type CheckOutcome = z.output<typeof checkOutcomeSchema>
