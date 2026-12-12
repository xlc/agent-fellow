import { createHash } from "node:crypto"
import type { Hex } from "../types.ts"

/** Each row has a fixed field order and contains only the evidence for one discrepancy. */
export function findingFingerprint(
  rows: readonly (readonly (string | number | null)[])[],
): Hex {
  const serialized = rows.map((row) => JSON.stringify(row)).sort()
  return `0x${createHash("sha256").update(JSON.stringify(serialized)).digest("hex")}`
}
