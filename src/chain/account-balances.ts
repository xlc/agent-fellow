import { z } from "zod"
import type { StorageCodecs } from "./codecs.ts"
import {
  ChainError,
  type Hex,
  type RuntimeDescriptor,
  type StorageChange,
} from "./source.ts"

const units = z.union([z.bigint().nonnegative(), z.int().nonnegative()])
const balanceData = z.object({
  data: z.object({ free: units, reserved: units }),
})
export const accountIdSchema = z.string().min(1).max(256)

export type AccountBalanceChanges = ReadonlyMap<
  string,
  { before: bigint; after: bigint }
>

export function accountBalances(
  runtime: RuntimeDescriptor,
  codecs: StorageCodecs,
) {
  try {
    const codec = codecs.find(runtime, "System", "Account")
    if (!codec || !balanceData.safeParse(codec.fallback).success) return
    return {
      layout: codec.layout,
      prefix: codec.prefix(),
      balance(raw: Uint8Array | null) {
        if (raw === null) return 0n
        const { data } = balanceData.parse(codec.decode(raw))
        return BigInt(data.free) + BigInt(data.reserved)
      },
      account(key: Hex) {
        const args = codec.decodeKey(key)
        const decoded =
          args?.length === 1 ? accountIdSchema.safeParse(args[0]) : undefined
        return decoded?.success ? decoded.data : accountIdSchema.parse(key)
      },
    }
  } catch (error) {
    if (error instanceof ChainError && error.kind === "unsupported") return
    throw error
  }
}

type AccountBalances = NonNullable<ReturnType<typeof accountBalances>>

/** Compare endpoints of one block. A failed decode leaves a coverage gap. */
export function balanceChanges(
  accounts: AccountBalances,
  delta: { changes: readonly StorageChange[]; undo: readonly StorageChange[] },
): AccountBalanceChanges | undefined {
  const balances = new Map<string, { before: bigint; after: bigint }>()
  try {
    for (const [index, row] of delta.changes.entries()) {
      if (row.childTrie !== null || !row.key.startsWith(accounts.prefix))
        continue
      const previous = delta.undo[index]
      if (!previous) return
      const before = accounts.balance(previous.value)
      const after = accounts.balance(row.value)
      if (before !== after)
        balances.set(accounts.account(row.key), { before, after })
    }
  } catch {
    return undefined
  }
  return balances
}
