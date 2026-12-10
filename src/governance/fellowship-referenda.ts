import { getDynamicBuilder, getLookupFn } from "@polkadot-api/metadata-builders"
import { decAnyMetadata, unifyMetadata } from "@polkadot-api/substrate-bindings"
import type { SubstrateClient } from "@polkadot-api/substrate-client"
import { decodeStorageValue } from "../chain/codecs.ts"
import { bytes, fromHex, hash, toHex } from "../chain/rpc.ts"
import { ChainError, type Hex } from "../chain/source.ts"
import { storageLayout } from "../chain/storage-layout.ts"
import { mainStorageValues } from "../chain/storage-source.ts"
import type { GovernanceView } from "./proposals.ts"
import {
  callIdentity,
  type ReferendaView,
  type ReferendumCandidate,
} from "./referenda.ts"

export const collectivesGenesis =
  "0x46ee89aa2eedd13e988962630ec9fb7565964cf5023bb351f2b6b25c1b68b0b2"

// Verified against finalized Collectives spec 2007000. Compare the reachable storage layouts on each view.
const layouts = {
  PreimageFor:
    "0xf233d57924c50cc8b5751128ee2886876fcd0bc8ca319b97d2881455b3096e6a",
  ReferendumCount:
    "0x3be0a546bf4dd5fd4ed6488a9769d0796850c6cbee34d19dbecefeffe40b9ce4",
  ReferendumInfoFor:
    "0x9bd18ed42a2d9b6a7b7cd9cf8d34b414d468d8c00ac44270351f354b95b04402",
}

export async function fellowshipReferenda(
  client: SubstrateClient,
  blockHash: Hex,
  signal: AbortSignal,
): Promise<ReferendaView & Pick<GovernanceView, "preimage">> {
  const genesis = hash(
    await client.request("chainSpec_v1_genesisHash", [], signal),
  )
  if (genesis !== collectivesGenesis)
    throw new ChainError("genesis-mismatch", "Expected Polkadot Collectives")
  const raw = bytes(
    await client.request("state_getMetadata", [blockHash], signal),
  )
  const metadata = unifyMetadata(decAnyMetadata(fromHex(raw)))
  const pallet = "FellowshipReferenda"
  const checked = (pallet: string, name: keyof typeof layouts) => {
    const storage = metadata.pallets.find((p) => p.name === pallet)?.storage
    const item = storage?.items.find((i) => i.name === name)
    if (
      !storage ||
      !item ||
      storageLayout(metadata.lookup, storage, item) !== layouts[name]
    )
      throw new ChainError("unsupported", `Unknown ${pallet}.${name} layout`)
    return item
  }
  checked(pallet, "ReferendumCount")
  const info = checked(pallet, "ReferendumInfoFor")
  const lookup = getLookupFn(metadata)
  const shape = info.type.tag === "map" && lookup(info.type.value.value)
  const ongoing = shape && shape.type === "enum" && shape.value.Ongoing
  const record = ongoing && ongoing.type === "lookupEntry" && ongoing.value
  const origin = record && record.type === "struct" && record.value.origin
  if (!origin)
    throw new ChainError(
      "unsupported",
      "Missing Fellowship referendum origin codec",
    )
  const builder = getDynamicBuilder(lookup)
  const originCodec = builder.buildDefinition(origin.id)
  const count = builder.buildStorage(pallet, "ReferendumCount")
  const polls = builder.buildStorage(pallet, "ReferendumInfoFor")
  return {
    genesis,
    blockHash,
    async preimage(identity, signal) {
      checked("Preimage", "PreimageFor")
      const entry = builder.buildStorage("Preimage", "PreimageFor")
      const key = entry.keys.enc([identity.hash, identity.length])
      const value = await client.request(
        "state_getStorage",
        [key, blockHash],
        signal,
      )
      if (value === null) return null
      const call = toHex(decodeStorageValue(entry.value, fromHex(bytes(value))))
      const stored = callIdentity(call)
      if (stored.hash !== identity.hash || stored.length !== identity.length)
        throw new ChainError(
          "incomplete",
          "Stored preimage differs from its hash or length",
        )
      return call
    },
    async *pages(signal) {
      const encoded = await client.request(
        "state_getStorage",
        [count.keys.enc(), blockHash],
        signal,
      )
      const limit: number =
        encoded === null
          ? count.fallback
          : decodeStorageValue(count.value, fromHex(bytes(encoded)))
      const pageSize = 128
      for (let first = 0; first < limit; first += pageSize) {
        const keys = Array.from(
          { length: Math.min(pageSize, limit - first) },
          (_, i) => bytes(polls.keys.enc(first + i)),
        )
        const values = await mainStorageValues(client, blockHash, keys, signal)
        const rows: ReferendumCandidate[] = []
        for (const [offset, value] of values.entries()) {
          if (value === null) continue
          const poll = decodeStorageValue(polls.value, fromHex(bytes(value)))
          if (poll.type !== "Ongoing") continue
          const { track, origin, proposal, enactment } = poll.value
          if (proposal.type === "Legacy")
            throw new ChainError(
              "unsupported",
              "Ongoing legacy referendum lacks its call length",
            )
          rows.push({
            index: first + offset,
            track,
            origin: toHex(originCodec.enc(origin)),
            enactment: {
              kind: enactment.type === "At" ? "at" : "after",
              blocks: enactment.value,
            },
            call:
              proposal.type === "Inline"
                ? { kind: "inline", bytes: toHex(proposal.value) }
                : {
                    kind: "lookup",
                    hash: hash(proposal.value.hash),
                    length: proposal.value.len,
                  },
          })
        }
        yield { kind: "ongoing", rows }
      }
      yield { kind: "complete", blockHash }
    },
  }
}
