import { defineInvariant } from "../../src/invariants/definition.ts"
import { frameMigrationControls } from "../../src/runtime/frame-migrations.ts"
import type { Hex } from "../../src/types.ts"

export default defineInvariant({
  id: "total-issuance",
  revision: "1",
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
        return {
          kind: "run",
          observation,
          key: "asset-hub-native-balance-audit-v1",
          build({ storage, computed }) {
            const rows = storage.map({
              childTrie: null,
              prefix,
              codec: accounts,
              encode: (key: Hex) => key,
              decodeKey: (key) => key,
            })
            const total = rows.sum("free plus reserved", (value) => {
              const { data } = value as {
                data: { free: bigint; reserved: bigint }
              }
              return data.free + data.reserved
            })
            const reported = storage.value({
              address,
              codec: issuance,
              whenMissing: () => 0n,
            })
            return computed("unverified issuance relation", () => {
              const issued = reported.get() as bigint
              const accounted = total.get()
              return {
                kind: "unsupported",
                reason: `Unverified issuance relation: reported=${issued}, free+reserved=${accounted}, difference=${issued - accounted}`,
              }
            })
          },
        }
      },
    }
  },
})
