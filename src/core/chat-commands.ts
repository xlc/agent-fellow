import { and, desc, eq, gte, sql } from "drizzle-orm"
import type { Config, KnownIssue } from "../config.ts"
import type { DatabaseConnection } from "../db/connection.ts"
import { chatCommands, observations } from "../db/core-schema.ts"
import { findingScope, type Hex, hashSchema, idSchema } from "../types.ts"
import type { ResultFrame } from "./protocol.ts"

export function matchingIssue(config: Config, frame: ResultFrame) {
  const { genesis, checkId, revision, outcome } = frame
  if (outcome.kind !== "evaluated" || !outcome.condition) return
  const scope = findingScope({
    genesis,
    checkId,
    revision,
    condition: outcome.condition,
    status: outcome.status,
  })
  return config.knownIssues.find((issue) => findingScope(issue) === scope)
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
  return !!core.db
    .select({ event: chatCommands.eventId })
    .from(chatCommands)
    .where(
      and(
        eq(chatCommands.issueScope, findingScope(issue)),
        gte(chatCommands.passSequence, latestPass(core, issue)),
      ),
    )
    .get()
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
  if (!issue || observation.sequence <= latestPass(core, issue)) return
  const current = latestResult(core, issue, true)
  if (current && matchingIssue(config, current) === issue) return issue
}

type ChatCommand =
  | { kind: "status"; issueId?: string }
  | { kind: "ack"; issueId: string }
  | { kind: "ack-alert"; genesis: Hex; resultId: string }

export function parseChatCommand(text: string): ChatCommand | undefined {
  if (text.length > 150) return
  const [verb, target, extra] = text.trim().split(/\s+/u, 3)
  if (extra) return
  if (verb === "status" && target === undefined) return { kind: "status" }
  if (target === undefined || !idSchema.safeParse(target).success) return
  if (verb === "status" || verb === "ack")
    return { kind: verb, issueId: target }
}

export function parseAlertAction(value: string): ChatCommand | undefined {
  if (value.length > 195) return
  const [hash, resultId, extra] = value.split("/")
  const genesis = hashSchema.safeParse(hash)
  if (extra !== undefined || !genesis.success || !resultId) return
  if (idSchema.safeParse(resultId).success)
    return { kind: "ack-alert", genesis: genesis.data, resultId }
}

export function executeChatCommand(
  core: DatabaseConnection,
  config: Config,
  identity: { providerId: string; eventId: string; ownerUserId: string },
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

      const issue =
        command.kind === "ack-alert"
          ? issueForResult(core, config, command.genesis, command.resultId)
          : config.knownIssues.find(({ id }) => id === command.issueId)
      const reply = issue
        ? `Acknowledgment recorded for ${issue.id}.`
        : command.kind === "ack-alert"
          ? "This alert no longer identifies an open known issue."
          : "Unknown issue."
      core.db
        .insert(chatCommands)
        .values({
          ...identity,
          issueScope: issue && findingScope(issue),
          passSequence: issue && latestPass(core, issue),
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
