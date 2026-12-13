import { fileURLToPath } from "node:url"
import { Blake2256, Storage } from "@polkadot-api/substrate-bindings"
import { assetHubGenesis } from "../../src/chain/polkadot-genesis.ts"
import { bytes, fromHex, toHex } from "../../src/chain/rpc.ts"
import type { RuntimeContext } from "../../src/invariants/definition.ts"
import type { Hex } from "../../src/types.ts"
import type { chopsticksStorage } from "../chain/chopsticks-fork.ts"

export const convictionVotingLockId = "0x7079636f6e766f74"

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
