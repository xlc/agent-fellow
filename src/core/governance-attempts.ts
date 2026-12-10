import { isDeepStrictEqual } from "node:util"
import { and, eq, isNotNull, sql } from "drizzle-orm"
import { z } from "zod"
import type { Config } from "../config.ts"
import type { DatabaseConnection } from "../db/connection.ts"
import { actions, attempts } from "../db/core-schema.ts"
import {
  type Operation,
  operationSchema,
  type Settlement,
  type SubmissionEvidence,
  submissionSchema,
} from "../governance/reconcile.ts"
import { hashSchema, idSchema } from "../types.ts"
import { eligiblePause, type PauseEvidence } from "./pause-plans.ts"
import type { MonitorReadiness } from "./protocol.ts"

const reservationSchema = z.strictObject({
  operation: operationSchema,
  actionId: idSchema,
  evidence: idSchema,
  revision: idSchema,
  genesis: hashSchema,
  delegate: hashSchema,
  proxyFor: z.string().min(1),
})
const signedRequest = z.strictObject({
  reservation: reservationSchema,
  signed: submissionSchema,
})

/** A preparation owns its delegate lane before performing nonce, fee or signing work. */
export function reserveGovernanceAttempt(
  core: DatabaseConnection,
  config: Config,
  session: MonitorReadiness,
  claim: PauseEvidence,
  delegatePublicKey: string,
  operation: Operation,
  now = Date.now(),
) {
  if (config.dryRun) return null
  const delegate = hashSchema.parse(delegatePublicKey)
  return core.native
    .transaction(() => {
      const plan = eligiblePause(core, config, session, claim, now)
      if (!plan?.proxyFor) return null
      if (operation.kind === "vote") {
        const selected = core.db
          .select({ index: actions.referendumIndex })
          .from(actions)
          .where(eq(actions.id, claim.actionId))
          .get()
        if (
          selected?.index !== operation.index ||
          plan.action.vote !== operation.vote ||
          operation.account !== plan.proxyFor
        )
          return null
      } else {
        if (!plan.action.propose) return null
        if (operation.kind === "submit" && operation.track !== plan.track)
          return null
      }
      // A delegate rotation must not allow a second submission for this action.
      const active = core.native
        .query(
          "SELECT 1 FROM attempts WHERE action_id=? AND signer_lane IS NOT NULL AND status IN ('preparing','running','unknown') LIMIT 1",
        )
        .get(claim.actionId)
      if (active) return null
      const genesis = plan.action.targetGenesis
      const id = crypto.randomUUID()
      return (
        core.db
          .insert(attempts)
          .values({
            id,
            actionId: claim.actionId,
            signerLane: JSON.stringify([genesis, delegate]),
            startedAt: now,
            status: "preparing",
            request: {
              ...claim,
              genesis,
              delegate,
              proxyFor: plan.proxyFor,
              operation: operationSchema.parse(operation),
            },
          })
          .onConflictDoNothing()
          .returning({ id: attempts.id })
          .get()?.id ?? null
      )
    })
    .immediate()
}

/** Losing the process before the signed evidence commit proves no broadcast was permitted. */
export function discardUnsignedAttempts(
  core: DatabaseConnection,
  now = Date.now(),
) {
  return core.native.run(
    "UPDATE attempts SET status='cancelled', finished_at=? WHERE signer_lane IS NOT NULL AND status='preparing'",
    [now],
  ).changes
}

/** Commit once before handing signed bytes to RPC. Each retry gets its own immutable evidence. */
export function persistSignedAttempt(
  core: DatabaseConnection,
  config: Config,
  session: MonitorReadiness,
  id: string,
  signed: SubmissionEvidence,
  now = Date.now(),
) {
  return core.native
    .transaction(() => {
      const row = core.db
        .select()
        .from(attempts)
        .where(
          and(
            eq(attempts.id, id),
            eq(attempts.status, "preparing"),
            isNotNull(attempts.signerLane),
          ),
        )
        .get()
      if (!row) return false
      const reservation = reservationSchema.parse(row.request)
      const evidence = submissionSchema.parse(signed)
      const plan = eligiblePause(core, config, session, reservation, now)
      if (
        !plan ||
        config.dryRun ||
        !isDeepStrictEqual(evidence.operation, reservation.operation)
      )
        return false
      if (
        evidence.genesis !== reservation.genesis ||
        evidence.delegate !== reservation.delegate ||
        evidence.proxyFor !== reservation.proxyFor
      )
        return false
      core.db
        .update(attempts)
        .set({ status: "running", request: { reservation, signed: evidence } })
        .where(eq(attempts.id, id))
        .run()
      return true
    })
    .immediate()
}

/** Only the process that knows it has not invoked the RPC may cancel its own reservation. */
export function cancelBeforeBroadcast(
  core: DatabaseConnection,
  id: string,
  now = Date.now(),
) {
  return (
    core.native.run(
      "UPDATE attempts SET status='cancelled',finished_at=? WHERE id=? AND signer_lane IS NOT NULL AND status IN ('preparing','running')",
      [now, id],
    ).changes === 1
  )
}

export function outstandingSubmissions(core: DatabaseConnection) {
  return core.db
    .select({ id: attempts.id, request: attempts.request })
    .from(attempts)
    .where(
      and(
        isNotNull(attempts.signerLane),
        sql`${attempts.status} IN ('running','unknown')`,
      ),
    )
    .all()
    .map(({ id, request }) => ({ id, ...signedRequest.parse(request) }))
}

export function selectPoll(
  core: DatabaseConnection,
  actionId: string,
  index: number,
) {
  if (!Number.isSafeInteger(index) || index < 0)
    throw new Error("Invalid referendum index")
  const change = core.native.run(
    "UPDATE actions SET referendum_index=?1 WHERE id=?2 AND kind='pause' AND (referendum_index IS NULL OR referendum_index=?1)",
    [index, actionId],
  )
  if (change.changes !== 1)
    throw new Error("Selected referendum conflicts with the stored action")
}

/** Settle the original attempt even if its source action has since been superseded. */
export function settleGovernanceAttempt(
  core: DatabaseConnection,
  id: string,
  decision: Settlement,
  now = Date.now(),
) {
  const status = decision.status === "unresolved" ? "unknown" : decision.status
  if (status === "pending") return
  return core.native
    .transaction(() => {
      const row = core.db
        .select()
        .from(attempts)
        .where(
          and(
            eq(attempts.id, id),
            isNotNull(attempts.signerLane),
            sql`${attempts.status} IN ('running','unknown')`,
          ),
        )
        .get()
      if (!row) return
      if (decision.status === "confirmed" && decision.referendum !== null)
        selectPoll(core, row.actionId, decision.referendum)
      core.db
        .update(attempts)
        .set({
          status,
          receipt: decision,
          finishedAt: status === "unknown" ? null : now,
        })
        .where(eq(attempts.id, id))
        .run()
    })
    .immediate()
}
