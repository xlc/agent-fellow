import { z } from "zod"
import type { BlockRef } from "../chain/source.ts"
import { blockIdentitySchema, type CheckOutcome, idSchema } from "../types.ts"

const phaseSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("idle") }),
  z.object({
    kind: z.literal("unknown"),
    id: idSchema.optional(),
    reason: z.string(),
  }),
  z.object({ kind: z.enum(["complete", "stuck"]), id: idSchema }),
  z.object({
    kind: z.enum(["pending", "running"]),
    id: idSchema,
    /** Profile-defined marker that changes when the migration makes progress. */
    progress: z.string().nullable(),
    /** Verified on-chain start height, when available. */
    startedAt: z.int().nonnegative().nullable(),
  }),
])

export const migrationStateSchema = z.object({
  block: blockIdentitySchema,
  observedAt: z.int().nonnegative(),
  phase: phaseSchema,
  /** Observation time of the last confirmed change or the first reliable sample. */
  progressSince: z.int().nonnegative().nullable(),
})

export type MigrationPhase = z.output<typeof phaseSchema>
export type MigrationState = z.output<typeof migrationStateSchema>

export function observeMigration(
  phase: MigrationPhase,
  block: Pick<BlockRef, "hash" | "number">,
  observedAt: number,
  previous: MigrationState | null,
  continuous: boolean,
): MigrationState {
  const sameBlock = previous?.block.hash === block.hash
  const at = sameBlock ? previous.observedAt : observedAt
  const state: MigrationState = {
    block: { hash: block.hash, number: block.number },
    observedAt: at,
    phase,
    progressSince: null,
  }
  if (!("progress" in phase)) return state
  if (phase.progress !== null) state.progressSince = at
  if (!previous) return state
  const adjacent = continuous && previous.block.number + 1 === block.number
  if (!adjacent && !sameBlock) return state
  const prior = previous.phase
  if (!("progress" in prior) || prior.id !== phase.id) return state
  if (
    prior.startedAt !== null &&
    phase.startedAt !== null &&
    phase.startedAt !== prior.startedAt
  )
    return state
  // Returning to pending starts a fresh run.
  if (prior.kind === "running" && phase.kind === "pending") return state
  state.phase = { ...phase, startedAt: phase.startedAt ?? prior.startedAt }
  if (
    prior.kind === phase.kind &&
    phase.progress !== null &&
    phase.progress === prior.progress
  )
    state.progressSince = previous.progressSince ?? at
  return state
}

export function migrationHealth(
  state: MigrationState,
  progressMs?: number,
): CheckOutcome {
  const { phase, progressSince, observedAt } = state
  switch (phase.kind) {
    case "unknown":
      return { kind: "unsupported", reason: phase.reason }
    case "idle":
      return { kind: "evaluated", status: "ok", message: "No active migration" }
    case "complete":
      return {
        kind: "evaluated",
        status: "ok",
        message: `Migration ${phase.id} completed`,
      }
    case "stuck":
      return {
        kind: "evaluated",
        status: "error",
        message: `Migration ${phase.id} is stuck`,
      }
    default: {
      if (progressMs !== undefined && progressSince === null)
        return {
          kind: "unsupported",
          reason: `No reliable progress marker for ${phase.id}`,
        }
      const elapsed = progressSince === null ? null : observedAt - progressSince
      const stalled =
        progressMs !== undefined && elapsed !== null && elapsed >= progressMs
      return {
        kind: "evaluated",
        status: stalled ? "warning" : "ok",
        message: stalled
          ? `Migration ${phase.id} has shown no progress for ${elapsed} ms`
          : `Migration ${phase.id} is ${phase.kind}`,
        details: {
          startedAt: phase.startedAt,
          progress: phase.progress,
          elapsedMs: elapsed,
        },
      }
    }
  }
}
