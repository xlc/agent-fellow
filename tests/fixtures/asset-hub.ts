import { fileURLToPath } from "node:url"
import {
  Blake2256,
  compactNumber,
  Storage,
  u128,
} from "@polkadot-api/substrate-bindings"
import { assetHubGenesis } from "../../src/chain/polkadot-genesis.ts"
import { bytes, fromHex, toHex } from "../../src/chain/rpc.ts"
import type { RuntimeContext } from "../../src/invariants/definition.ts"
import type { Hex } from "../../src/types.ts"
import type { chopsticksStorage } from "../chain/chopsticks-fork.ts"

export const convictionVotingLockId = "0x7079636f6e766f74"

export function assetHubMetadata() {
  return Bun.file(
    new URL("../../.papi/metadata/asset-hub.scale", import.meta.url),
  ).bytes()
}

export function transferVector(amounts: bigint[]): Hex {
  // ApplyExtrinsic(2), Asset Hub Balances.Transfer, AccountId32 pair, u128, no topics.
  const prefix = fromHex(`0x00020000000a02${"01".repeat(32)}${"02".repeat(32)}`)
  return toHex(
    Buffer.concat([
      compactNumber.enc(amounts.length),
      ...amounts.flatMap((amount) => [
        prefix,
        u128.enc(amount),
        Uint8Array.of(0),
      ]),
    ]),
  )
}

export const assetHubBlock = {
  number: 24_216_168,
  hash: "0xfe20cf39964872059c525c9de86eac46f7feebf4121b89e6ebf546d8ae74592c",
  parentHash:
    "0x49ffb0d73ae4a2dab319ed73f42da80cb617f479af0f29eb62bf98a5f05b5120",
} as const

export const assetHubMigrationKeys: Hex[] = [
  bytes(Storage("System")("LastRuntimeUpgrade").enc()),
  bytes(Storage("MultiBlockMigrations")("Cursor").enc()),
]

export async function assetHubRuntime(
  fork: ReturnType<typeof chopsticksStorage>,
): Promise<RuntimeContext> {
  const pinned = await fork.pin({
    branch: assetHubBlock.hash,
    number: assetHubBlock.number,
    genesis: assetHubGenesis,
    endpoint:
      process.env.ASSET_HUB_TEST_RPC ??
      "https://asset-hub-polkadot-rpc.n.dwellir.com",
    dbPath: fileURLToPath(
      new URL(
        `../../chopsticks-asset-hub-${assetHubBlock.number}.sqlite`,
        import.meta.url,
      ),
    ),
    keys: assetHubMigrationKeys,
  })
  const metadata = fromHex(pinned.metadata)
  const installed = {
    blockHash: assetHubBlock.hash,
    codeHash: pinned.codeHash,
    specName: pinned.specName,
    specVersion: pinned.specVersion,
    metadataHash: toHex(Blake2256(metadata)),
    metadata,
  } as const
  return {
    genesis: assetHubGenesis,
    installed,
    execution: { ...installed, blockHash: assetHubBlock.parentHash },
  }
}
