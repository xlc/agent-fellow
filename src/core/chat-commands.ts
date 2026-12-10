import { and, desc, eq, sql } from "drizzle-orm"
import type { Config, KnownIssue } from "../config.ts"
import type { DatabaseConnection } from "../db/connection.ts"
import {
  actions,
  attempts,
  chatCommands,
  observations,
} from "../db/core-schema.ts"
import { notificationDeliverySchema } from "../notifications/protocol.ts"
import { findingScope, type Hex, idSchema } from "../types.ts"
import type { ResultFrame } from "./protocol.ts"

function matchesIssue(
  issue: KnownIssue,
  { genesis, checkId, revision, outcome }: ResultFrame,
) {
  if (issue.genesis !== genesis || issue.checkId !== checkId) return false
  if (outcome.kind !== "evaluated") return false
  return (
    issue.revision === revision &&
    issue.condition === outcome.condition &&
    issue.status === outcome.status
  )
}

export function matchingIssue(config: Config, frame: ResultFrame) {
  return config.knownIssues.find((issue) => matchesIssue(issue, frame))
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
  const issue = matchingIssue(config, observation.payload)
  if (!issue) return
  const current = latestResult(core, issue, true)
  if (!current || !matchesIssue(issue, current)) return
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
  if (verb === "ack-alert") return parseAlertAction(target)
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
  const lookup =
    command.kind === "ack-alert"
      ? eq(actions.id, command.deliveryId)
      : sql`EXISTS (
      SELECT 1 FROM ${attempts} WHERE action_id=${actions.id}
        AND status='delivered' AND json_extract(receipt,'$.receipt.messageId')=${command.messageId}
    )`
  const intent = core.db
    .select({ intent: actions.intent })
    .from(actions)
    .where(
      and(
        eq(actions.kind, "notify"),
        eq(actions.notificationProviderId, identity.providerId),
        eq(actions.destination, identity.destination),
        lookup,
      ),
    )
    .get()?.intent
  if (intent) return notificationDeliverySchema.parse(intent)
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
      return issueForResult(core, config, alert.genesis, alert.notice.resultId)
    return
  }
  const issue = config.knownIssues.find(({ id }) => id === command.issueId)
  if (issue) return { issue, passSequence: latestPass(core, issue) }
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
      const issue = acknowledgment?.issue
      // A Matrix reaction can be an ordinary reaction to a room message.
      if (!issue && command.kind === "ack-message") return
      const reply = issue
        ? `Acknowledgment recorded for ${issue.id}.`
        : command.kind !== "ack"
          ? "This alert no longer identifies an open known issue."
          : "Unknown issue."
      core.db
        .insert(chatCommands)
        .values({
          providerId: identity.providerId,
          eventId: identity.eventId,
          ownerUserId: identity.ownerUserId,
          issueScope: issue && findingScope(issue),
          passSequence: acknowledgment?.passSequence,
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
    const condition =
      outcome.kind === "evaluated" && outcome.condition
        ? ` (${outcome.condition})`
        : ""
    observation = `Latest check result ${status}${condition} at #${block.number} ${block.hash} (revision ${revision}, result ${frame.id}).`
  }
  return `${issue.id} (${issue.checkId}, revision ${issue.revision}, ${issue.status}, ${issue.condition}) is ${isAcknowledged(core, issue) ? "acknowledged" : "unacknowledged"}. ${observation}`
}
