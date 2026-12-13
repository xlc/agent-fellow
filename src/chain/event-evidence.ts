import { z } from "zod"
import { blockIdentitySchema } from "../types.ts"

export const eventPhaseSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ApplyExtrinsic"), value: z.int().nonnegative() }),
  z.object({ type: z.literal("Initialization") }),
  z.object({ type: z.literal("Finalization") }),
])

const nativeTransferSchema = z.strictObject({
  index: z.int().nonnegative(),
  phase: eventPhaseSchema,
  from: z.string().min(1).max(64),
  to: z.string().min(1).max(64),
  amount: z.string().regex(/^(?:0|[1-9][0-9]{0,38})$/),
})
export type NativeTransfer = z.output<typeof nativeTransferSchema>

export const transferEvidenceSchema = z.strictObject({
  source: blockIdentitySchema,
  transfer: nativeTransferSchema,
  minimum: z.string().regex(/^[1-9][0-9]{0,38}$/),
  branch: z.enum(["selected", "orphaned", "finalized"]),
})
