import {
  type CheckResult,
  defineStorageInvariant,
  storageSum,
  storageValue,
} from "../../src/monitor/index.ts"
import {
  assetHubMigrationStorage,
  assetHubStorage,
} from "../../src/runtime/asset-hub-storage.ts"
import {
  assetHubGenesis,
  frameMigrationControls,
} from "../../src/runtime/frame-migrations.ts"

// This runtime uses System.Account as the balances account store.
const verifiedCodeHash =
  "0x5b3096591215e8965fcd3a1b20ebe4d982443dcc6262021bd597cdd84d4bd136"
const toleranceDot = 1000n
const tolerancePlancks = toleranceDot * 10n ** 10n

export function evaluateIssuance(reported: bigint, accounted: bigint) {
  const difference = reported - accounted
  const withinTolerance =
    difference > -tolerancePlancks && difference < tolerancePlancks
  return {
    status: withinTolerance ? "ok" : "error",
    ...(withinTolerance
      ? {}
      : {
          condition: difference > 0n ? "issuance-excess" : "issuance-shortfall",
        }),
    message: `Native DOT issuance minus account balances is ${difference} plancks (limit ${toleranceDot} DOT)`,
    details: {
      reportedPlancks: String(reported),
      accountedPlancks: String(accounted),
      signedDifferencePlancks: String(difference),
      tolerancePlancks: String(tolerancePlancks),
    },
  } satisfies CheckResult
}

export default defineStorageInvariant(
  {
    id: "total-issuance",
    revision: "2",
    chains: [assetHubGenesis],
    needsExecutionRuntime: true,
    storage: {
      reported: storageValue(assetHubStorage("Balances", "TotalIssuance"), {
        fallback: 0n,
      }),
      accounted: storageSum(
        assetHubStorage("System", "Account"),
        ({ data }) => data.free + data.reserved,
      ),
    },
    guard(runtime, codecs) {
      const { controls, observe } = frameMigrationControls(
        runtime,
        codecs,
        assetHubMigrationStorage,
      )
      return {
        controls,
        select(ctx) {
          const observation = observe(ctx)
          const migration = observation.phase
          if (migration.kind === "unknown")
            return {
              kind: "unsupported",
              reason: migration.reason,
              observation,
            }
          if ("id" in migration && migration.kind !== "complete")
            return {
              kind: "deferred",
              observation,
              migrationId: migration.id,
              reason: "Native accounting is transitional",
            }
          if (runtime.installed.codeHash !== verifiedCodeHash)
            return {
              kind: "unsupported",
              reason: "Unverified native balance accounting runtime",
              observation,
            }
          return { kind: "ready", observation }
        },
      }
    },
  },
  ({ reported, accounted }) => evaluateIssuance(reported, accounted),
)
