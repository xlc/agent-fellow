import { defineInvariant } from "../../src/invariants/definition.ts"
import { frameMigrationControls } from "../../src/runtime/frame-migrations.ts"
import type { CheckOutcome } from "../../src/types.ts"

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
    kind: "evaluated",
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
  } satisfies CheckOutcome
}

export default defineInvariant({
  id: "total-issuance",
  revision: "2",
  needsExecutionRuntime: true,
  declare(runtime, codecs) {
    const { controls, observe } = frameMigrationControls(runtime, codecs)
    const accounts = codecs.get(runtime.installed, "System", "Account")
    const issuance = codecs.get(runtime.installed, "Balances", "TotalIssuance")
    if (
      accounts.layout !==
        "0x6e26d1d364a7bd2986569f843ed93109b344b975919da9a2941eb878fc8bd954" ||
      issuance.layout !==
        "0x20436400d24b6bb41eccae3f031804ff086d2fa322c86ed2ac6ea9f39440ed56"
    )
      return {
        kind: "unsupported",
        reason: "Unknown native balance storage layout",
      }
    const prefix = accounts.prefix()
    const address = { childTrie: null, key: issuance.key() }
    return {
      controls,
      data: { keys: [address], mainTriePrefixes: [prefix] },
      select(ctx) {
        const observation = observe(ctx)
        const migration = observation.phase
        if (migration.kind === "unknown")
          return { kind: "unsupported", reason: migration.reason, observation }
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
        return {
          kind: "run",
          observation,
          key: "asset-hub-native-issuance",
          build({ storage, computed }) {
            const total = storage.sumValues(
              "free plus reserved",
              { childTrie: null, prefix },
              (raw) => {
                const { data } = accounts.decode(raw) as {
                  data: { free: bigint; reserved: bigint }
                }
                return data.free + data.reserved
              },
            )
            const reported = storage.value({
              address,
              codec: issuance,
              whenMissing: () => 0n,
            })
            return computed("native issuance tolerance", () =>
              evaluateIssuance(reported.get() as bigint, total.get()),
            )
          },
        }
      },
    }
  },
})
