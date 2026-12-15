import { z } from "zod"
import { nativeTransferSchema } from "../src/chain/event-evidence.ts"
import { hashSchema } from "../src/types.ts"

export const historyHeight = z
  .string()
  .regex(/^\d+$/)
  .transform(Number)
  .pipe(z.int().positive())

const block = {
  genesis: hashSchema,
  number: z.int().positive(),
  timestamp: z.int().nonnegative().max(8.64e15).nullable(),
}
export const historyRow = z.union([
  z.strictObject({
    ...block,
    hash: hashSchema,
    parent: hashSchema,
    // The collector preserves absolute System.Events indexes in block order.
    transfers: z
      .array(nativeTransferSchema)
      .refine(
        (rows) =>
          rows.every(({ index }, i) => index > (rows[i - 1]?.index ?? -1)),
        "Transfer indexes must increase within each block",
      ),
  }),
  z.strictObject({
    ...block,
    hash: hashSchema.nullable(),
    parent: hashSchema.nullable(),
    error: z.string().min(1),
  }),
])
export type TransferHistoryRow = z.output<typeof historyRow>
