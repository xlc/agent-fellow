import type { ConfigInput } from "../../src/config.ts"
import type { GovernanceView } from "../../src/governance/proposals.ts"
import type { ApprovedProposal } from "../../src/governance/referenda.ts"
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
  propose = true,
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
            propose,
            vote: "aye",
          },
        ],
      },
    ],
  }
}

export function inlineView(
  proposal: ApprovedProposal,
  blockHash: Hex,
  index: number | null,
) {
  return {
    genesis: proposal.genesis,
    blockHash,
    index,
    async *pages() {
      if (this.index !== null)
        yield {
          kind: "ongoing",
          rows: [
            {
              ...proposal,
              index: this.index,
              call: { kind: "inline", bytes: proposal.call },
            },
          ],
        } as const
      yield { kind: "complete", blockHash } as const
    },
    async poll() {
      return {
        kind: "ongoing",
        vote: null,
        votable: true,
        needsDecisionDeposit: false,
      }
    },
    async preimage() {
      throw new Error("Unexpected preimage read for an inline proposal")
    },
  } satisfies GovernanceView & { index: number | null }
}
