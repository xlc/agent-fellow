import type { CheckInput } from "../src/core/scripts.ts"

const { block, label }: CheckInput = await Bun.stdin.json()
console.log(
  JSON.stringify({
    status: "ok",
    message: `Received the pinned block for ${label}`,
    details: { hash: block.hash, number: block.number },
  }),
)
