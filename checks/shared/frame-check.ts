import { assetHubStorage } from "../../src/runtime/asset-hub-storage.ts"
import { frameMigrationControls } from "../../src/runtime/frame-migrations.ts"

export const frameProfile = {
  needsExecutionRuntime: true,
  guard(runtime, codecs) {
    const { controls, observe } = frameMigrationControls(runtime, codecs)
    return {
      controls,
      select(context) {
        const observation = observe(context)
        const { phase } = observation
        if (phase.kind === "unknown")
          return { kind: "unsupported", reason: phase.reason, observation }
        if ("id" in phase && phase.kind !== "complete")
          return {
            kind: "deferred",
            migrationId: phase.id,
            reason: "FRAME runtime migration is unresolved",
            observation,
          }
        return { kind: "ready", observation }
      },
    }
  },
} satisfies CheckProfile

export const frameCheck = assetHubStorage.checks(frameProfile)

import type { CheckProfile } from "../../src/invariants/storage.ts"
