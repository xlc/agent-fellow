import { z } from "zod"

export type Hex = `0x${string}`

export const hashSchema = z
  .custom<Hex>(
    (value) => typeof value === "string" && /^0x[0-9a-f]{64}$/i.test(value),
  )
  .transform((hex): Hex => `0x${hex.slice(2).toLowerCase()}`)

export const idSchema = z.string().regex(/^[\w:.-]{1,128}$/)

export function findingScope({
  genesis,
  checkId,
  revision,
  condition,
  status,
}: {
  genesis: Hex
  checkId: string
  revision: string
  condition: string
  status: string
}) {
  return JSON.stringify([genesis, checkId, revision, condition, status])
}

export const jsonValueSchema = z.json()
export type JsonValue = z.output<typeof jsonValueSchema>

export const blockIdentitySchema = z.strictObject({
  hash: hashSchema,
  number: z.int().nonnegative(),
})

const checkDetails = {
  condition: idSchema.optional(),
  details: jsonValueSchema.optional(),
}
const passingResult = z.strictObject({
  status: z.literal("ok"),
  message: z.string().optional(),
  ...checkDetails,
})
const reportedFinding = z.strictObject({
  status: z.enum(["warning", "error"]),
  message: z.string(),
  ...checkDetails,
})
export const checkResultSchema = z.discriminatedUnion("status", [
  passingResult,
  reportedFinding,
])

export const checkOutcomeSchema = z.discriminatedUnion("kind", [
  z.discriminatedUnion("status", [
    passingResult.extend({ kind: z.literal("evaluated") }),
    reportedFinding.extend({ kind: z.literal("evaluated") }),
  ]),
  z.strictObject({
    kind: z.literal("deferred"),
    migrationId: idSchema,
    reason: z.string(),
  }),
  z.strictObject({ kind: z.literal("unsupported"), reason: z.string() }),
  z.strictObject({ kind: z.literal("execution-error"), message: z.string() }),
])

export type CheckOutcome = z.output<typeof checkOutcomeSchema>
