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

/** A selected poll makes preimage and proposal work obsolete, including an in-flight signature. */
export function eligibleOperation(
  core: DatabaseConnection,
  config: Config,
  session: MonitorReadiness,
  claim: PauseEvidence,
  operation: Operation,
  now: number,
) {
  if (config.dryRun) return
  const plan = eligiblePause(core, config, session, claim, now)
  if (!plan?.proxyFor) return
  if (operation.kind === "vote") {
    if (
      plan.referendumIndex !== operation.index ||
      plan.action.vote !== operation.vote ||
      plan.proxyFor !== operation.account
    )
      return
  } else {
    if (plan.referendumIndex !== null || !plan.action.propose) return
    if (operation.kind === "submit" && plan.track !== operation.track) return
  }
  return {
    genesis: plan.action.targetGenesis,
    proxyFor: plan.proxyFor,
    proposal: plan.action.proposal,
  }
}

export function hasActiveGovernanceAttempt(
  core: DatabaseConnection,
  actionId: string,
) {
  return (
    core.native
      .query(
        "SELECT 1 FROM attempts WHERE action_id=? AND signer_lane IS NOT NULL AND status IN ('preparing','running','unknown') LIMIT 1",
      )
      .get(actionId) !== null
  )
}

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
  return core.native
    .transaction(() => {
      const target = eligibleOperation(
        core,
        config,
        session,
        claim,
        operation,
        now,
      )
      if (!target) return null
      const delegate = hashSchema.parse(delegatePublicKey)
      // A delegate rotation must not allow a second submission for this action.
      if (hasActiveGovernanceAttempt(core, claim.actionId)) return null
      const id = crypto.randomUUID()
      return (
        core.db
          .insert(attempts)
          .values({
            id,
            actionId: claim.actionId,
            signerLane: JSON.stringify([target.genesis, delegate]),
            startedAt: now,
            status: "preparing",
            request: {
              ...claim,
              genesis: target.genesis,
              proxyFor: target.proxyFor,
              delegate,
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
      if (
        !eligibleOperation(
          core,
          config,
          session,
          reservation,
          reservation.operation,
          now,
        )
      )
        return false
      if (!isDeepStrictEqual(evidence.operation, reservation.operation))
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
    `UPDATE actions SET referendum_index=?1 WHERE id=?2 AND kind='pause'
       AND (referendum_index=?1 OR (referendum_index IS NULL AND NOT EXISTS (
         SELECT 1 FROM attempts WHERE action_id=?2 AND signer_lane IS NOT NULL AND status IN ('running','unknown')
       )))`,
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
      core.db
        .update(attempts)
        .set({
          status,
          receipt: decision,
          finishedAt: status === "unknown" ? null : now,
        })
        .where(eq(attempts.id, id))
        .run()
      if (decision.status === "failed") {
        // The same incident and owner intent keep their action ID across new evidence.
        // A fresh block does not establish that repeating a failed dispatch is safe.
        core.db
          .update(actions)
          .set({
            status: "failed",
            governanceDecision: {
              reason: "dispatch-failed",
              attemptId: id,
              dispatch: decision.dispatch,
            },
          })
          .where(eq(actions.id, row.actionId))
          .run()
      }
      if (decision.status === "confirmed" && decision.referendum !== null)
        selectPoll(core, row.actionId, decision.referendum)
    })
    .immediate()
}
