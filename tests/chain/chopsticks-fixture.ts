import { createInterface } from "node:readline"
import { StorageLayer, StorageValueKind } from "@acala-network/chopsticks-core"

const common = new StorageLayer()
common.setAll({ "0xaa01": "0x01", "0xaa02": "0xff" })
const left = new StorageLayer(common)
left.setAll({ "0xaa01": "0x10", "0xaa03": "0x30" })
const right = new StorageLayer(common)
right.setAll({ "0xaa01": "0x20", "0xaa02": null, "0xaa04": "0x40" })
const tip = new StorageLayer(right)
tip.setAll({ "0xaa04": "0x41" })
const blocks = { common, left, right, tip }

type Request = { branch: keyof typeof blocks } & (
  | { kind: "values"; keys: string[] }
  | { kind: "page"; prefix: string; cursor: string | null; size: number }
)

for await (const line of createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
})) {
  const request: Request = JSON.parse(line)
  const storage = blocks[request.branch]
  const result =
    request.kind === "values"
      ? (await storage.getMany(request.keys, false)).map((value) =>
          value === StorageValueKind.Deleted ? null : (value ?? null),
        )
      : await storage.getKeysPaged(
          request.prefix,
          request.size,
          request.cursor ?? "0x",
        )
  process.stdout.write(`${JSON.stringify(result)}\n`)
}
