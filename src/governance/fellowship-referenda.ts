import { getDynamicBuilder, getLookupFn } from "@polkadot-api/metadata-builders"
import {
  AccountId,
  decAnyMetadata,
  unifyMetadata,
} from "@polkadot-api/substrate-bindings"
import type { SubstrateClient } from "@polkadot-api/substrate-client"
import { z } from "zod"
import { decodeStorageValue } from "../chain/codecs.ts"
import { bytes, fromHex, hash, toHex } from "../chain/rpc.ts"
import { ChainError, type Hex } from "../chain/source.ts"
import { storageLayout } from "../chain/storage-layout.ts"
import { mainStorageValues } from "../chain/storage-source.ts"
import { hashSchema } from "../types.ts"
import type { GovernanceView } from "./proposals.ts"
import {
  callIdentity,
  matchProposal,
  type ReferendumCandidate,
} from "./referenda.ts"

export const collectivesGenesis =
  "0x46ee89aa2eedd13e988962630ec9fb7565964cf5023bb351f2b6b25c1b68b0b2"

export const fellowshipCall = z
  .discriminatedUnion("type", [
    z.object({ type: z.literal("Inline"), value: z.instanceof(Uint8Array) }),
    z.object({
      type: z.literal("Lookup"),
      value: z.object({ hash: hashSchema, len: z.int().nonnegative() }),
    }),
  ])
  .transform((proposal): ReferendumCandidate["call"] =>
    proposal.type === "Inline"
      ? { kind: "inline", bytes: toHex(proposal.value) }
      : {
          kind: "lookup",
          hash: proposal.value.hash,
          length: proposal.value.len,
        },
  )

// Verified against finalized Collectives spec 2007000. Compare the reachable storage layouts on each view.
const layouts = {
  Proxies: "0xf9e422e8037db809608c8967389357939744f17fb4e84794845321a7f37eac22",
  Members: "0x0cb41d1572b1af66659e59d5db7f09c697c51056b3dfa5f7439aad57a7c46088",
  Voting: "0x3de08449a28679f11b2668221e59ff42bb5d5b41bd9cbaa92ad477e4682eb2ab",
  PreimageFor:
    "0xf233d57924c50cc8b5751128ee2886876fcd0bc8ca319b97d2881455b3096e6a",
  ReferendumCount:
    "0x3be0a546bf4dd5fd4ed6488a9769d0796850c6cbee34d19dbecefeffe40b9ce4",
  ReferendumInfoFor:
    "0x9bd18ed42a2d9b6a7b7cd9cf8d34b414d468d8c00ac44270351f354b95b04402",
}

// MinRankOfClass in the verified Collectives 2.7.0 runtime.
function minimumRank(track: number) {
  if (track >= 1 && track <= 9) return track
  if (track >= 11 && track <= 16) return track - 8
  if (track >= 21 && track <= 26) return track - 18
  if (track >= 31 && track <= 33) return track - 28
  throw new ChainError("unsupported", "Unverified Fellowship voting track")
}

export function accountId(account: string) {
  return account.startsWith("0x")
    ? hash(account)
    : toHex(AccountId().enc(account))
}

function address(account: string) {
  return AccountId().dec(fromHex(accountId(account)))
}

export type FellowshipView = GovernanceView & {
  delegation(
    owner: string,
    delegate: string,
    signal: AbortSignal,
  ): Promise<{
    grants: { type: string; delay: number }[]
    exclusiveImmediateType: string | null
  }>
  referendum(
    index: number,
    signal: AbortSignal,
  ): Promise<ReferendumCandidate | null>
}

export async function fellowshipReferenda(
  client: SubstrateClient,
  blockHash: Hex,
  signal: AbortSignal,
): Promise<FellowshipView> {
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
  async function read(
    pallet: string,
    name: keyof typeof layouts,
    signal: AbortSignal,
    ...args: unknown[]
  ) {
    checked(pallet, name)
    const entry = builder.buildStorage(pallet, name)
    const raw = await client.request(
      "state_getStorage",
      [entry.keys.enc(...args), blockHash],
      signal,
    )
    return raw === null
      ? null
      : decodeStorageValue(entry.value, fromHex(bytes(raw)))
  }
  function decodePoll(index: number, value: string) {
    const poll = decodeStorageValue(polls.value, fromHex(bytes(value)))
    if (poll.type !== "Ongoing") return null
    const { track, origin, proposal, enactment } = poll.value
    if (proposal.type === "Legacy")
      throw new ChainError(
        "unsupported",
        "Ongoing legacy referendum lacks its call length",
      )
    const candidate: ReferendumCandidate = {
      index,
      track,
      origin: toHex(originCodec.enc(origin)),
      enactment: {
        kind: enactment.type === "At" ? "at" : "after",
        blocks: enactment.value,
      },
      call: fellowshipCall.parse(proposal),
    }
    return {
      candidate,
      needsDecisionDeposit: poll.value.decision_deposit === undefined,
    }
  }
  async function readPoll(index: number, signal: AbortSignal) {
    const raw = await client.request(
      "state_getStorage",
      [polls.keys.enc(index), blockHash],
      signal,
    )
    if (raw === null)
      throw new ChainError("incomplete", "Selected referendum is absent")
    return decodePoll(index, bytes(raw))
  }
  return {
    genesis,
    blockHash,
    async delegation(owner, delegate, signal) {
      const expected = accountId(delegate)
      // The verified ProxyType layout has only fieldless variants.
      const row = await read("Proxy", "Proxies", signal, address(owner))
      const grants: { type: string; delay: number }[] = []
      for (const entry of row?.[0] ?? []) {
        if (accountId(entry.delegate) === expected)
          grants.push({ type: entry.proxy_type.type, delay: entry.delay })
      }
      const only = grants.length === 1 ? grants[0] : undefined
      return {
        grants,
        exclusiveImmediateType: only?.delay === 0 ? only.type : null,
      }
    },
    async referendum(index, signal) {
      return (await readPoll(index, signal))?.candidate ?? null
    },
    async poll(index, proposal, account, signal) {
      if (proposal.genesis !== genesis)
        throw new ChainError(
          "genesis-mismatch",
          "Proposal belongs to another chain",
        )
      const ongoing = await readPoll(index, signal)
      if (!ongoing) return { kind: "closed" }
      if (!matchProposal(proposal)(ongoing.candidate))
        return { kind: "replaced" }

      // Voting policy is runtime code. The poll and membership layouts alone cannot establish eligibility.
      const code = await client.request(
        "state_getStorageHash",
        ["0x3a636f6465", blockHash],
        signal,
      )
      if (
        code !==
        "0x94c5f0bab639b97b5b06a59bab8402309634a1d9a033f78fe29ad2c3cdaa0332"
      )
        throw new ChainError(
          "unsupported",
          "Unverified Fellowship voting policy",
        )
      const required = minimumRank(ongoing.candidate.track)
      const voter = address(account)
      const [rank, vote] = await Promise.all([
        read("FellowshipCollective", "Members", signal, voter),
        read("FellowshipCollective", "Voting", signal, index, voter),
      ])
      return {
        kind: "ongoing",
        votable: rank !== null && rank >= required,
        needsDecisionDeposit: ongoing.needsDecisionDeposit,
        vote: vote === null ? null : vote.type === "Aye" ? "aye" : "nay",
      }
    },
    async preimage(identity, signal) {
      const value = await read("Preimage", "PreimageFor", signal, [
        identity.hash,
        identity.length,
      ])
      if (value === null) return null
      const call = toHex(value)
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
          const ongoing = decodePoll(first + offset, value)
          if (ongoing) rows.push(ongoing.candidate)
        }
        yield { kind: "ongoing", rows }
      }
      yield { kind: "complete", blockHash }
    },
  }
}
