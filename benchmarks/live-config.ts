import assert from "node:assert/strict"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { monitorConfig, validateConfig } from "../src/config.ts"
import { assetHubGenesis } from "../src/runtime/frame-migrations.ts"
export const root = fileURLToPath(new URL("../", import.meta.url))
export function liveMonitorConfig(
  rpc: string,
  dir: string,
  scope: "full" | "controls",
) {
  const invariants = [
    {
      id: "migration-health",
      module: join(root, "checks/migration-health.ts"),
    },
  ]
  if (scope === "full")
    invariants.push({
      id: "total-issuance",
      module: join(root, "checks/total-issuance/index.ts"),
    })
  const config = validateConfig(
    {
      dataDirectory: dir,
      chains: [
        {
          genesis: assetHubGenesis,
          label: "Polkadot Asset Hub",
          rpc,
          monitor: {
            trustStorageFeed: true,
            limits: {
              snapshotBatchSize: 1000,
              fetchConcurrency: 4,
              maxBufferedHeads: 128,
              evaluationTimeoutMs: 240000,
            },
            invariants,
          },
        },
      ],
    },
    dir,
  )
  const target = config.chains[0]
  assert(target)
  return monitorConfig(config, target)
}
