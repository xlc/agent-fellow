import { and, eq, isNull, type SQL, sql } from "drizzle-orm"
import type { Hex } from "../chain/source.ts"
import { type Config, isAccountingInvariant } from "../config.ts"
import type { DatabaseConnection } from "../db/connection.ts"
import type { Observation } from "../db/core-repository.ts"
import { actions, observations } from "../db/core-schema.ts"
import type { Operation } from "../governance/reconcile.ts"
import type { ObservationResult } from "./observations.ts"
import type { MonitorReadiness } from "./protocol.ts"

function configuredPlans(config: Config, frame: ObservationResult) {
  const plans = []
  if (frame.outcome.kind !== "evaluated" || frame.outcome.status === "ok")
    return []
  if (frame.branch == null || frame.runtime == null) return []
  const chain = config.chains.find((c) => c.genesis === frame.genesis)
  if (!isAccountingInvariant(chain?.monitor, frame.checkId)) return []
  for (const rule of config.rules) {
    if (
      rule.sourceGenesis !== frame.genesis ||
      rule.checkId !== frame.checkId ||
      rule.status !== frame.outcome.status
    )
      continue
    for (const action of rule.actions) {
      if (action.kind !== "pause") continue
      const target = config.chains.find(
        (c) => c.genesis === action.targetGenesis,
      )?.governance
      if (
        !target ||
        (action.propose && !target.allowProposal) ||
        (action.vote && !target.allowVote)
      )
        continue
      plans.push({
        ruleId: rule.id,
        action,
        track: target.track,
        proxyFor: target.proxyFor ?? null,
      })
    }
  }
  return plans
}

type Plan = ReturnType<typeof configuredPlans>[number]

function planKey(incident: string, plan: Plan) {
  // Owner settings can include nested JSON objects. Their key order does not change the action.
  return JSON.stringify(["pause", incident, plan], (_key, value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value))
      return value
    return Object.fromEntries(
      Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    )
  })
}

/** Runs synchronously inside the observation receipt transaction. */
export function updatePausePlans(
  core: DatabaseConnection,
  config: Config,
  observation: Observation,
) {
  if (observation.scriptState !== null) return
  const frame = observation.payload
  if (frame.kind === "event") return
  if (frame.kind === "correction") {
    core.native.run(
      "UPDATE actions SET status='superseded' WHERE kind='pause' AND status IN ('pending','blocked','dry-run') AND genesis=? AND evidence=?",
      [frame.genesis, frame.orphanedResultId],
    )
    return
  }
  const incident = observation.incidentId
  if (incident) {
    for (const plan of configuredPlans(config, frame)) {
      core.db
        .insert(actions)
        .values({
          id: crypto.randomUUID(),
          kind: "pause",
          status: "pending",
          ruleId: plan.ruleId,
          incidentId: incident,
          genesis: frame.genesis,
          evidence: frame.id,
          destination: plan.action.targetGenesis,
          intent: plan,
          dedupKey: planKey(incident, plan),
        })
        .onConflictDoUpdate({
          target: actions.dedupKey,
          set: {
            evidence: frame.id,
            status: sql`CASE WHEN ${actions.status} = 'dry-run' THEN 'dry-run' ELSE 'pending' END`,
            governanceDecision: sql`CASE WHEN ${actions.status} = 'dry-run' THEN ${actions.governanceDecision} END`,
          },
          setWhere: sql`${actions.status} IN ('pending','blocked','superseded','dry-run')`,
        })
        .run()
    }
  }
  core.native.run(
    `UPDATE actions SET status='superseded' WHERE kind='pause' AND status IN ('pending','blocked','dry-run') AND genesis=?1 AND evidence<>?2
    AND EXISTS (SELECT 1 FROM incidents i WHERE i.id=actions.incident_id AND i.check_id=?3)`,
    [frame.genesis, frame.id, frame.checkId],
  )
}

export type PauseEvidence = {
  actionId: string
  evidence: string
  revision: string
}

function pauseRows(core: DatabaseConnection, filter: SQL | undefined) {
  return core.db
    .select({
      id: actions.id,
      incident: actions.incidentId,
      identity: actions.dedupKey,
      referendumIndex: actions.referendumIndex,
      payload: observations.payload,
      checkId: observations.checkId,
      revision: observations.revision,
      previewedExtrinsic: sql<Hex | null>`CASE WHEN ${actions.status} = 'dry-run' THEN json_extract(${actions.governanceDecision}, '$.unsignedExtrinsic') END`,
    })
    .from(actions)
    .innerJoin(
      observations,
      and(
        eq(actions.genesis, observations.genesis),
        eq(actions.evidence, observations.id),
      ),
    )
    .where(
      and(
        eq(actions.kind, "pause"),
        eq(observations.orphaned, false),
        isNull(observations.scriptState),
        filter,
      ),
    )
    .all()
}

function authorizedPlan(
  config: Config,
  session: MonitorReadiness,
  row: ReturnType<typeof pauseRows>[number],
  revision: string | null,
  now: number,
) {
  const frame = row.payload
  if (frame.kind !== "result" || !row.checkId || !revision || !row.incident)
    return
  const incident = row.incident
  if (
    !session.allowsAccountingViolation(
      frame,
      row.checkId,
      revision,
      config.freshnessMs,
      now,
    )
  )
    return
  return configuredPlans(config, frame).find(
    (plan) => planKey(incident, plan) === row.identity,
  )
}

/** Re-read the exact evidence and active owner rule after every asynchronous preparation step. */
export function eligiblePause(
  core: DatabaseConnection,
  config: Config,
  session: MonitorReadiness,
  claim: PauseEvidence,
  now = Date.now(),
) {
  const [row] = pauseRows(
    core,
    and(
      eq(actions.id, claim.actionId),
      eq(actions.evidence, claim.evidence),
      sql`${actions.status} IN ('pending','dry-run')`,
    ),
  )
  if (!row) return
  const plan = authorizedPlan(config, session, row, claim.revision, now)
  if (plan)
    return {
      ...plan,
      referendumIndex: row.referendumIndex,
      previewedExtrinsic: row.previewedExtrinsic,
    }
}

/** A selected poll makes preimage and proposal work obsolete. */
export function eligibleOperation(
  core: DatabaseConnection,
  config: Config,
  session: MonitorReadiness,
  claim: PauseEvidence,
  operation: Operation,
  now = Date.now(),
) {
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
    target: {
      genesis: plan.action.targetGenesis,
      proxyFor: plan.proxyFor,
      proposal: plan.action.proposal,
    },
    previewedExtrinsic: plan.previewedExtrinsic,
  }
}

/** Capture only currently authorized work from the monitor's ready checkpoint. */
export function readyPauseClaims(
  core: DatabaseConnection,
  config: Config,
  session: MonitorReadiness,
  sequence: number,
  now = Date.now(),
) {
  const rows = pauseRows(
    core,
    and(
      sql`${actions.status} IN ('pending','dry-run')`,
      eq(actions.genesis, session.genesis),
      eq(observations.sequence, sequence),
    ),
  )
  return rows.flatMap((row) => {
    const revision = row.revision
    if (!revision) return []
    const plan = authorizedPlan(config, session, row, revision, now)
    return plan
      ? [
          {
            claim: { actionId: row.id, evidence: row.payload.id, revision },
            targetGenesis: plan.action.targetGenesis,
          },
        ]
      : []
  })
}

/** Guard writes made after runtime reads against a later observation or fork. */
export function recordPauseDecision(
  core: DatabaseConnection,
  claim: PauseEvidence,
  status: "pending" | "done" | "blocked" | "dry-run",
  decision: typeof actions.$inferInsert.governanceDecision,
) {
  return (
    core.db
      .update(actions)
      .set({ status, governanceDecision: decision })
      .where(
        and(
          eq(actions.id, claim.actionId),
          eq(actions.evidence, claim.evidence),
          sql`${actions.status} IN ('pending','dry-run')`,
        ),
      )
      .returning({ id: actions.id })
      .get() !== undefined
  )
}
