import type { ConfigInput } from "../../src/config.ts"
import type { Hex } from "../../src/types.ts"
import { issuance, otherGenesis, genesis as source } from "./monitor-replay.ts"

export const sourceChain = {
  genesis: source,
  label: "Source",
  rpc: "ws://localhost:9944",
} as const
export const modulePath = "checks/issuance.ts"

export function issuanceMonitor(
  category: "accounting" | "general" | "migration-health" = "accounting",
) {
  return {
    invariants: [{ module: modulePath, checks: [{ id: issuance, category }] }],
  }
}

export const proposal = { id: "owned", settings: { target: "configured" } }

export function pauseConfig(
  governance: NonNullable<ConfigInput["chains"][number]["governance"]> = {
    track: 0,
  },
  targetGenesis: Hex = otherGenesis,
): ConfigInput {
  return {
    chains: [
      { ...sourceChain, monitor: issuanceMonitor() },
      {
        genesis: targetGenesis,
        label: "Target",
        rpc: "wss://example.invalid",
        governance,
      },
    ],
    rules: [
      {
        id: "owner",
        sourceGenesis: source,
        checkId: issuance,
        status: "error",
        actions: [
          {
            kind: "pause",
            targetGenesis,
            proposal,
            propose: true,
            vote: "aye",
          },
        ],
      },
    ],
  }
}
