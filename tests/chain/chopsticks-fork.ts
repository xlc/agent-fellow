import { createInterface } from "node:readline"
import { Readable } from "node:stream"
import { fileURLToPath } from "node:url"
import type { Hex } from "../../src/chain/source.ts"
import type {
  PinnedBlockRequest,
  PinnedRuntime,
  Request,
} from "./chopsticks-fixture.ts"
import { RpcFixture } from "./rpc-fixture.ts"

export function chopsticksStorage() {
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
  async function call<T>(request: Request): Promise<T> {
    subprocess.stdin.write(`${JSON.stringify(request)}\n`)
    const [{ value, done }] = await Promise.all([
      responses.next(),
      subprocess.stdin.flush(),
    ])
    if (done) throw new Error("Chopsticks fixture closed while serving a block")
    return JSON.parse(value)
  }
  const values = (branch: string, keys: Hex[]) =>
    call<(Hex | null)[]>({ branch, kind: "values", keys })
  const page = (
    branch: string,
    prefix: Hex,
    cursor: Hex | null,
    size: number,
  ) => call<Hex[]>({ branch, kind: "page", prefix, cursor, size })
  return {
    values,
    page,
    pin(request: PinnedBlockRequest) {
      return call<PinnedRuntime>({ ...request, kind: "pin" })
    },
    overlay(branch: string, rows: RequestRows, parent?: string) {
      return call<null>({ branch, kind: "overlay", rows, parent })
    },
    async readSmallPrefix(branch: string, prefix: Hex) {
      const keys = await page(branch, prefix, null, 16)
      if (keys.length >= 16) throw new Error("Fixture exceeds reference page")
      const data = await values(branch, keys)
      return keys.flatMap((key, index) => {
        const value = data[index]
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

type RequestRows = Extract<Request, { kind: "overlay" }>["rows"]

export function chopsticksFork() {
  const storage = chopsticksStorage()
  const branches = new Map<Hex, string>()
  function branchAt(block: Hex, trie: Hex | null = null) {
    const branch = branches.get(block)
    if (trie !== null || branch === undefined)
      throw new Error("Unexpected fixture scope")
    return branch
  }
  const node = new RpcFixture({
    values: (block, trie, keys) => storage.values(branchAt(block, trie), keys),
    page: (block, trie, prefix, cursor, size) =>
      storage.page(branchAt(block, trie), prefix, cursor, size),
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
    reference: (hash: Hex) => storage.readSmallPrefix(branchAt(hash), "0xaa"),
    close: storage.close,
  }
}
