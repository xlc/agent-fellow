import { z } from "zod"

export type Hex = `0x${string}`

export const hashSchema = z
  .custom<Hex>(
    (value) => typeof value === "string" && /^0x[0-9a-f]{64}$/i.test(value),
  )
  .transform((hex): Hex => `0x${hex.slice(2).toLowerCase()}`)

export const idSchema = z.string().regex(/^[\w:.-]{1,128}$/)

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue }

// Validate in place so JSON object keys survive parsing without a lossy copy.
export const jsonValueSchema = z.custom<JsonValue>((value) =>
  isJsonValue(value, new Set()),
)

function isJsonValue(value: unknown, ancestors: Set<object>): boolean {
  if (value === null) return true
  if (typeof value === "number") {
    return (
      Number.isFinite(value) &&
      (!Number.isInteger(value) || Number.isSafeInteger(value))
    )
  }
  if (typeof value !== "object") {
    return typeof value === "string" || typeof value === "boolean"
  }
  if (ancestors.has(value)) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  if (
    prototype !== Object.prototype &&
    prototype !== null &&
    !Array.isArray(value)
  )
    return false
  ancestors.add(value)
  const children: unknown[] = Array.isArray(value)
    ? value
    : Object.values(value)
  for (const child of children) {
    if (!isJsonValue(child, ancestors)) return false
  }
  ancestors.delete(value)
  return true
}

export const blockIdentitySchema = z.strictObject({
  hash: hashSchema,
  number: z.int().nonnegative(),
})

export const checkOutcomeSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("evaluated"),
    status: z.enum(["ok", "warning", "error"]),
    message: z.string(),
    details: jsonValueSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal("deferred"),
    migrationId: idSchema,
    reason: z.string(),
  }),
  z.strictObject({ kind: z.literal("unsupported"), reason: z.string() }),
  z.strictObject({ kind: z.literal("execution-error"), message: z.string() }),
])

export type CheckOutcome = z.output<typeof checkOutcomeSchema>
