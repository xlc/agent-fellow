import { and, desc, eq, sql } from "drizzle-orm"
import type { Config, KnownIssue } from "../config.ts"
import type { DatabaseConnection } from "../db/connection.ts"
import {
  actions,
  attempts,
  chatCommands,
  observations,
} from "../db/core-schema.ts"
import { findingScope, type Hex, idSchema } from "../types.ts"
import { matchesIssueScope, matchingSuppression } from "./known-issues.ts"
import type { ResultFrame } from "./protocol.ts"

export function matchingAcknowledgmentIssue(
  config: Config,
  frame: ResultFrame,
) {
  return config.knownIssues.find(
    (issue) =>
      issue.fingerprint === undefined && matchesIssueScope(issue, frame),
  )
}

function latestPass(core: DatabaseConnection, issue: KnownIssue) {
  return (
    core.native
      .query<{ sequence: number }, [Hex, string]>(
        `SELECT sequence FROM observations
         WHERE genesis=? AND check_id=? AND orphaned=0
           AND script_state IS NOT 'pending' AND json_extract(payload,'$.outcome.status')='ok'
         ORDER BY sequence DESC LIMIT 1`,
      )
      .get(issue.genesis, issue.checkId)?.sequence ?? 0
  )
}

function latestResult(
  core: DatabaseConnection,
  issue: KnownIssue,
  evaluated = false,
) {
  const frame = core.db
    .select({ payload: observations.payload })
    .from(observations)
    .where(
      and(
        eq(observations.genesis, issue.genesis),
        eq(observations.checkId, issue.checkId),
        eq(observations.orphaned, false),
        sql`${observations.scriptState} IS NOT 'pending'`,
        sql`json_extract(${observations.payload},'$.kind')='result'`,
        evaluated
          ? sql`json_extract(${observations.payload},'$.outcome.kind')='evaluated'`
          : undefined,
      ),
    )
    .orderBy(desc(observations.sequence))
    .limit(1)
    .get()?.payload
  return frame?.kind === "result" ? frame : undefined
}

export function isAcknowledged(core: DatabaseConnection, issue: KnownIssue) {
  const passSequence = core.db
    .select({ sequence: chatCommands.passSequence })
    .from(chatCommands)
    .where(eq(chatCommands.issueScope, findingScope(issue)))
    .orderBy(desc(chatCommands.passSequence))
    .limit(1)
    .get()?.sequence
  return passSequence != null && passSequence >= latestPass(core, issue)
}

export function issueForResult(
  core: DatabaseConnection,
  config: Config,
  genesis: Hex,
  resultId: string,
) {
  const observation = core.db
    .select()
    .from(observations)
    .where(
      and(eq(observations.genesis, genesis), eq(observations.id, resultId)),
    )
    .get()
  if (observation?.payload.kind !== "result" || observation.orphaned) return
  if (
    observation.scriptState === "pending" ||
    observation.scriptState === "recheck"
  )
    return
  const issue = matchingAcknowledgmentIssue(config, observation.payload)
  if (!issue) return
  const current = latestResult(core, issue, true)
  if (!current || !matchesIssueScope(issue, current)) return
  const passSequence = latestPass(core, issue)
  if (observation.sequence > passSequence) return { issue, passSequence }
}

export type ChatCommand =
  | { kind: "status"; issueId?: string }
  | { kind: "ack"; issueId: string }
  | { kind: "ack-alert"; deliveryId: string }
  | { kind: "ack-message"; messageId: string }

export function parseChatCommand(text: string): ChatCommand | undefined {
  if (text.length > 150) return
  const [verb, target, extra] = text.trim().split(/\s+/u, 3)
  if (extra) return
  if (verb === "status" && target === undefined) return { kind: "status" }
  if (target === undefined || !idSchema.safeParse(target).success) return
  if (verb === "status" || verb === "ack")
    return { kind: verb, issueId: target }
  if (verb === "ack-alert") return { kind: verb, deliveryId: target }
}

export function parseAlertAction(value: string): ChatCommand | undefined {
  if (idSchema.safeParse(value).success)
    return { kind: "ack-alert", deliveryId: value }
}

type CommandIdentity = {
  providerId: string
  eventId: string
  ownerUserId: string
  destination: string
}

function alertEvidence(
  core: DatabaseConnection,
  identity: CommandIdentity,
  command: Extract<ChatCommand, { kind: "ack-alert" | "ack-message" }>,
) {
  const scope = and(
    eq(actions.kind, "notify"),
    eq(actions.notificationProviderId, identity.providerId),
    eq(actions.destination, identity.destination),
  )
  const evidence = core.db.select({
    genesis: actions.genesis,
    resultId: actions.evidence,
  })
  if (command.kind === "ack-alert")
    return evidence
      .from(actions)
      .where(and(scope, eq(actions.id, command.deliveryId)))
      .get()
  return evidence
    .from(attempts)
    .innerJoin(actions, eq(actions.id, attempts.actionId))
    .where(
      and(
        scope,
        sql`${attempts.status}='delivered'`,
        sql`json_extract(${attempts.receipt},'$.receipt.messageId')=${command.messageId}`,
      ),
    )
    .get()
}

function resolveAcknowledgment(
  core: DatabaseConnection,
  config: Config,
  identity: CommandIdentity,
  command: Exclude<ChatCommand, { kind: "status" }>,
) {
  if (command.kind !== "ack") {
    const alert = alertEvidence(core, identity, command)
    if (alert)
      return issueForResult(core, config, alert.genesis, alert.resultId)
    return
  }
  const issue = config.knownIssues.find(({ id }) => id === command.issueId)
  if (issue)
    return {
      issue,
      passSequence: issue.fingerprint ? undefined : latestPass(core, issue),
    }
}

export function executeChatCommand(
  core: DatabaseConnection,
  config: Config,
  identity: CommandIdentity,
  command: ChatCommand,
) {
  if (command.kind === "status")
    return issueStatus(core, config, command.issueId)
  return core.native
    .transaction(() => {
      const handled = core.db
        .select({ reply: chatCommands.reply })
        .from(chatCommands)
        .where(
          and(
            eq(chatCommands.providerId, identity.providerId),
            eq(chatCommands.eventId, identity.eventId),
          ),
        )
        .get()
      if (handled) return handled.reply

      const acknowledgment = resolveAcknowledgment(
        core,
        config,
        identity,
        command,
      )
      const { issue, passSequence } = acknowledgment ?? {}
      // A Matrix reaction can be an ordinary reaction to a room message.
      if (!issue && command.kind === "ack-message") return
      const reply = issue
        ? issue.fingerprint
          ? `${issue.id} uses configured suppression.`
          : `Acknowledgment recorded for ${issue.id}.`
        : command.kind !== "ack"
          ? "This alert no longer identifies an open known issue."
          : "Unknown issue."
      core.db
        .insert(chatCommands)
        .values({
          providerId: identity.providerId,
          eventId: identity.eventId,
          ownerUserId: identity.ownerUserId,
          issueScope:
            issue && passSequence !== undefined
              ? findingScope(issue)
              : undefined,
          passSequence,
          reply,
          handledAt: Date.now(),
        })
        .run()
      return reply
    })
    .immediate()
}

function issueStatus(core: DatabaseConnection, config: Config, id?: string) {
  if (!id) {
    if (!config.knownIssues.length) return "No known issues are configured."
    const ids = config.knownIssues.slice(0, 10).map(({ id }) => id)
    const remaining = config.knownIssues.length - ids.length
    return `Known issues: ${ids.join(", ")}${remaining ? ` and ${remaining} more` : ""}`
  }
  const issue = config.knownIssues.find((issue) => issue.id === id)
  if (!issue) return "Unknown issue."
  const frame = latestResult(core, issue)
  let observation = "No check result recorded."
  if (frame) {
    const { outcome, block, revision } = frame
    const status = outcome.kind === "evaluated" ? outcome.status : outcome.kind
    observation = `Latest check result ${status} at #${block.number} ${block.hash} (revision ${revision}, result ${frame.id}).`
  }
  const status = issue.fingerprint
    ? frame && matchingSuppression([issue], frame)
      ? "suppressed"
      : "awaiting a matching result"
    : isAcknowledged(core, issue)
      ? "acknowledged"
      : "unacknowledged"
  return `${issue.id} (${issue.checkId}, revision ${issue.revision}, ${issue.status}) is ${status}. ${observation}`
}
