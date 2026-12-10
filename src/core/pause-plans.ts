import { and, eq, sql } from "drizzle-orm"
import type { Config } from "../config.ts"
import type { DatabaseConnection } from "../db/connection.ts"
import type { Observation } from "../db/core-repository.ts"
import { actions, observations } from "../db/core-schema.ts"
import type { MonitorReadiness, ResultFrame } from "./protocol.ts"

function configuredPlans(config: Config, frame: ResultFrame) {
  const plans = []
  if (frame.outcome.kind !== "evaluated" || frame.outcome.status === "ok")
    return []
  if (frame.branch === null || frame.runtime === null) return []
  const chain = config.chains.find((c) => c.genesis === frame.genesis)
  const check = chain?.monitor?.invariants.find((c) => c.id === frame.checkId)
  if (check?.category !== "accounting") return []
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
        proxyFor: target.signer?.proxyFor ?? null,
        dryRun: config.dryRun,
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
  if (frame.kind === "correction") {
    core.native.run(
      "UPDATE actions SET status='superseded' WHERE kind='pause' AND status='pending' AND genesis=? AND evidence=?",
      [frame.genesis, frame.orphanedResultId],
    )
    return
  }
  core.native.run(
    `UPDATE actions SET status='superseded' WHERE kind='pause' AND status='pending' AND genesis=?1
    AND EXISTS (SELECT 1 FROM incidents i WHERE i.id=actions.incident_id AND i.check_id=?2)`,
    [frame.genesis, frame.checkId],
  )
  const incident = observation.incidentId
  if (!incident) return
  for (const plan of configuredPlans(config, frame)) {
    const evidence = frame.id
    core.db
      .insert(actions)
      .values({
        id: crypto.randomUUID(),
        kind: "pause",
        status: "pending",
        ruleId: plan.ruleId,
        incidentId: incident,
        genesis: frame.genesis,
        evidence,
        destination: plan.action.targetGenesis,
        intent: plan,
        dedupKey: planKey(incident, plan),
      })
      .onConflictDoUpdate({
        target: actions.dedupKey,
        set: { evidence, status: "pending" },
        setWhere: eq(actions.status, "superseded"),
      })
      .run()
  }
}

export type PauseEvidence = {
  actionId: string
  evidence: string
  revision: string
}

/** Re-read the exact evidence and active owner rule after every asynchronous preparation step. */
export function eligiblePause(
  core: DatabaseConnection,
  config: Config,
  session: MonitorReadiness,
  claim: PauseEvidence,
  now = Date.now(),
) {
  const row = core.db
    .select({ action: actions, observation: observations })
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
        eq(actions.id, claim.actionId),
        eq(actions.kind, "pause"),
        eq(actions.evidence, claim.evidence),
        sql`${actions.status} IN ('pending','running')`,
      ),
    )
    .get()
  if (!row || row.observation.orphaned || row.observation.scriptState !== null)
    return
  const frame = row.observation.payload
  if (frame.kind !== "result" || !row.observation.checkId) return
  if (
    !session.allowsAccountingViolation(
      frame,
      row.observation.checkId,
      claim.revision,
      config.freshnessMs,
      now,
    )
  )
    return
  return configuredPlans(config, frame).find(
    (plan) => planKey(row.action.incidentId, plan) === row.action.dedupKey,
  )
}

/** Dry-run decisions remain auditable under a separate identity from live work. */
export function recordDryRunDecisions(
  core: DatabaseConnection,
  config: Config,
  session: MonitorReadiness,
  sequence: number,
  now = Date.now(),
) {
  if (!config.dryRun) return
  const pending = core.native
    .query<
      PauseEvidence,
      [string, number]
    >(`SELECT a.id AS actionId, a.evidence, o.revision
    FROM actions a JOIN observations o ON o.genesis=a.genesis AND o.id=a.evidence
    WHERE a.kind='pause' AND a.status='pending' AND o.genesis=? AND o.sequence=?`)
    .all(session.genesis, sequence)
  if (!pending.length) return
  core.native
    .transaction(() => {
      for (const claim of pending) {
        if (eligiblePause(core, config, session, claim, now))
          core.db
            .update(actions)
            .set({ status: "dry-run" })
            .where(eq(actions.id, claim.actionId))
            .run()
      }
    })
    .immediate()
}
