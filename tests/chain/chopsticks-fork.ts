import { createInterface } from "node:readline"
import { Readable } from "node:stream"
import { fileURLToPath } from "node:url"
import type { Hex } from "../../src/chain/source.ts"
import { RpcFixture } from "./rpc-fixture.ts"

export function chopsticksFork() {
  const subprocess = Bun.spawn(
    [
      "node",
      fileURLToPath(new URL("./chopsticks-fixture.ts", import.meta.url)),
    ],
    {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    },
  )
  const lines = createInterface({
    input: Readable.fromWeb(subprocess.stdout),
    crlfDelay: Infinity,
  })
  const responses = lines[Symbol.asyncIterator]()
  const branches = new Map<Hex, string>()
  async function call<T>(
    block: Hex,
    trie: Hex | null,
    request: object,
  ): Promise<T> {
    if (trie !== null || !branches.has(block))
      throw new Error("Unexpected fixture scope")
    subprocess.stdin.write(
      `${JSON.stringify({ branch: branches.get(block), ...request })}\n`,
    )
    const [{ value, done }] = await Promise.all([
      responses.next(),
      subprocess.stdin.flush(),
    ])
    if (done) throw new Error("Chopsticks fixture closed while serving a block")
    return JSON.parse(value)
  }
  const node = new RpcFixture({
    values: (block, trie, keys) => call(block, trie, { kind: "values", keys }),
    page: (block, trie, prefix, cursor, size) =>
      call(block, trie, { kind: "page", prefix, cursor, size }),
  })
  const left = node.block(2, node.base)
  const right = node.block(3, node.base)
  const tip = node.block(4, right)
  branches.set(tip.hash, "tip")
  branches.set(node.base.hash, "common")
  branches.set(left.hash, "left")
  branches.set(right.hash, "right")
  return {
    node,
    left,
    right,
    tip,
    async reference(hash: Hex) {
      const keys = await call<Hex[]>(hash, null, {
        kind: "page",
        prefix: "0xaa",
        cursor: null,
        size: 16,
      })
      if (keys.length >= 16) throw new Error("Fixture exceeds reference page")
      const values = await call<(Hex | null)[]>(hash, null, {
        kind: "values",
        keys,
      })
      return keys.flatMap((key, index) => {
        const value = values[index]
        return value == null ? [] : [{ key, value }]
      })
    },
    async close() {
      await subprocess.stdin.end()
      lines.close()
      if ((await subprocess.exited) !== 0)
        throw new Error("Chopsticks fixture failed")
    },
  }
}
