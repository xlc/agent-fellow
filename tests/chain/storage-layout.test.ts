import { expect, test } from "bun:test"
import {
  decAnyMetadata,
  unifyMetadata,
  type V14Lookup,
} from "@polkadot-api/substrate-bindings"
import { fromHex } from "../../src/chain/rpc.ts"
import { storageLayout } from "../../src/chain/storage-layout.ts"
import { RpcFixture } from "./rpc-fixture.ts"

function reference() {
  const metadata = unifyMetadata(
    decAnyMetadata(fromHex(new RpcFixture().base.metadata)),
  )
  const storage = metadata.pallets[0]?.storage
  const item = storage?.items[0]
  if (!storage || item?.type.tag !== "map")
    throw new Error("Missing fixture storage")
  return { lookup: metadata.lookup, storage, item, map: item.type.value }
}

test("compatible storage survives type ID changes and unrelated metadata edits", () => {
  const { lookup, storage, item, map } = reference()
  const before = storageLayout(lookup, storage, item)
  lookup.reverse().forEach((type, i) => {
    type.id = i
    type.docs = ["new documentation"]
  })
  map.key = 1
  map.value = 0
  expect(storageLayout(lookup, storage, item)).toBe(before)
})

test("storage layout distinguishes widths, key hashing, physical prefixes and defaults", () => {
  const { lookup, storage, item, map } = reference()
  const layout = () => storageLayout(lookup, storage, item)
  const values = [layout()]
  map.hashers = [{ tag: "Identity", value: undefined }]
  values.push(layout())
  map.value = map.key
  values.push(layout())
  storage.prefix = "NewPrefix"
  values.push(layout())
  item.modifier = 1
  item.fallback = "0x00"
  values.push(layout())
  item.fallback = "0xff"
  values.push(layout())
  expect(new Set(values).size).toBe(values.length)
})

test("recursive SCALE layouts retain field order and variant discriminants", () => {
  const { lookup, storage, item, map } = reference()
  const fields = [map.value, map.key].map((type, index) => ({
    name: `field${index}`,
    type,
    typeName: undefined,
    docs: [],
  }))
  const variant = { index: 0, name: "Node", fields, docs: [] }
  const def = {
    tag: "variant",
    value: [variant],
  } satisfies V14Lookup[number]["def"]
  const value = lookup[map.value]
  if (!value) throw new Error("Missing fixture value")
  value.def = def
  const before = storageLayout(lookup, storage, item)
  fields.reverse()
  const reversed = storageLayout(lookup, storage, item)
  expect(reversed).not.toBe(before)
  variant.index = 5
  expect(storageLayout(lookup, storage, item)).not.toBe(reversed)
})
