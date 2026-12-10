import { strict as assert } from "node:assert"
import type { Hex } from "../src/chain/source.ts"
import { RpcFixture } from "../tests/chain/rpc-fixture.ts"
import { idKey } from "../tests/reactive/fixture.ts"
export const size = Number(process.argv[2] ?? 2000)
assert(
  Number.isSafeInteger(size) && size > 0 && size <= 65536,
  "Use 1–65,536 accounts",
)
export const seed = 1701
export const node = new RpcFixture()
const initial = node.base.tries.get(null)
assert(initial)
export const byte = (n: number): Hex =>
  `0x${(n % 256).toString(16).padStart(2, "0")}`
for (let i = 0; i < size; i++) initial.set(idKey(i), byte(seed + i * 17))
