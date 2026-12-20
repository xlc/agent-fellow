import { and, eq, sql } from "drizzle-orm"
import type { Config, KnownIssue } from "../config.ts"
import type { DatabaseConnection } from "../db/connection.ts"
import { latestCheckResult } from "../db/core-repository.ts"
import {
  actions,
  attempts,
  chatCommands,
  observations,
} from "../db/core-schema.ts"
import { findingScope, type Hex, idSchema } from "../types.ts"
import { latestPass } from "./incidents.ts"
import { findKnownIssue } from "./known-issues.ts"

export const evaluatedForChat = sql`json_extract(${observations.payload},'$.outcome.kind')='evaluated'`

export function isAcknowledged(core: DatabaseConnection, issue: KnownIssue) {
  const passSequence = core.db
    .select({ sequence: chatCommands.passSequence })
    .from(chatCommands)
    .where(eq(chatCommands.issueScope, findingScope(issue)))
    // A later unack clears earlier acknowledgments, even if a pass is orphaned.
    .orderBy(sql`rowid DESC`)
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
  const issue = findKnownIssue(config.knownIssues, observation.payload)
  if (!issue || issue.fingerprint !== undefined) return
  const current = latestCheckResult(core, issue, evaluatedForChat)
  if (!current || findKnownIssue(config.knownIssues, current)?.id !== issue.id)
    return
  const passSequence = latestPass(core, issue)
  if (observation.sequence > passSequence) return { issue, passSequence }
}

type AlertAction =
  | { kind: "ack-alert"; deliveryId: string }
  | { kind: "ack-message"; messageId: string }

type Acknowledgment = { kind: "ack" | "unack"; issueId: string } | AlertAction

export type ChatQuery =
  | { kind: "issue-status"; issueId: string }
  | { kind: "incidents"; page: number }
  | { kind: "issues"; page: number }
  | { kind: "checks"; chain: number; page: number }
  | { kind: "check"; chain: number; checkId: string }

export type ChatCommand =
  | ChatQuery
  | Acknowledgment
  | { kind: "status" }
  | { kind: "update" }
  | { kind: "help" }
  | { kind: "unwatch" }
  | { kind: "watch"; minutes: number }
  | { kind: "run"; chain: number; checkId: string }

const defaultWatchMinutes = 10
const maxWatchMinutes = 60

export const chatHelp = [
  "Agent Fellow commands",
  "status — monitor health and chain numbers",
  "checks <chain> [page] — latest results",
  "check <chain> <check-id> — recent results and latest block",
  "run <chain> <check-id> — bring a scheduled check forward",
  "incidents [page] — open findings",
  "issues [page] — configured known issues",
  "status <issue-id> — acknowledgment and latest result",
  "ack <issue-id> / unack <issue-id> — silence or restore matching alerts",
  "ack-alert <delivery-id> — acknowledge a matching alert here",
  `watch [minutes] — status every minute (1–${maxWatchMinutes}, default ${defaultWatchMinutes})`,
  "unwatch — stop your updates here",
].join("\n")

function positiveNumber(value: string | undefined) {
  if (value && /^[1-9]\d{0,8}$/.test(value)) return Number(value)
}

export function parseChatCommand(text: string): ChatCommand | undefined {
  if (text.length > 160) return
  const [verb, target, argument, extra] = text.trim().split(/\s+/u, 4)
  if (extra) return
  if (verb === "checks" || verb === "check" || verb === "run") {
    const chain = positiveNumber(target)
    if (!chain) return
    if (verb === "checks") {
      const page = positiveNumber(argument ?? "1")
      if (page) return { kind: verb, chain, page }
    } else if (argument && idSchema.safeParse(argument).success)
      return { kind: verb, chain, checkId: argument }
    return
  }
  if (argument) return
  if (verb === "incidents" || verb === "issues") {
    const page = positiveNumber(target ?? "1")
    if (page) return { kind: verb, page }
    return
  }
  if (verb === "watch") {
    const minutes = target ? positiveNumber(target) : defaultWatchMinutes
    if (minutes && minutes <= maxWatchMinutes) return { kind: verb, minutes }
    return
  }
  if (!target) {
    if (!verb) return { kind: "help" }
    if (
      verb === "help" ||
      verb === "status" ||
      verb === "unwatch" ||
      verb === "update"
    )
      return { kind: verb }
    return
  }
  if (!idSchema.safeParse(target).success) return
  if (verb === "status") return { kind: "issue-status", issueId: target }
  if (verb === "ack" || verb === "unack") return { kind: verb, issueId: target }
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
  command: AlertAction,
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
  command: Acknowledgment,
) {
  if (!("issueId" in command)) {
    const alert = alertEvidence(core, identity, command)
    if (alert)
      return issueForResult(core, config, alert.genesis, alert.resultId)
    return
  }
  const issue = config.knownIssues.find(({ id }) => id === command.issueId)
  if (issue)
    return {
      issue,
      passSequence:
        issue.fingerprint || command.kind === "unack"
          ? undefined
          : latestPass(core, issue),
    }
}

export function recordCommand(
  core: DatabaseConnection,
  { providerId, eventId, ownerUserId }: CommandIdentity,
  reply: string,
  issue?: KnownIssue,
  passSequence?: number,
) {
  return (
    core.db
      .insert(chatCommands)
      .values({
        providerId,
        eventId,
        ownerUserId,
        issueScope:
          issue && !issue.fingerprint ? findingScope(issue) : undefined,
        passSequence,
        reply,
        handledAt: Date.now(),
      })
      .onConflictDoNothing()
      .returning({ id: chatCommands.eventId })
      .get() !== undefined
  )
}

export function applyAcknowledgment(
  core: DatabaseConnection,
  config: Config,
  identity: CommandIdentity,
  command: Acknowledgment,
) {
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
      let reply: string
      if (!issue)
        reply =
          "issueId" in command
            ? "Unknown issue."
            : "This alert no longer identifies an open known issue."
      else if (issue.fingerprint)
        reply = `${issue.id} uses configured suppression.`
      else if (command.kind === "unack")
        reply = `Acknowledgment cleared for ${issue.id}. Future findings follow the configured alert rules.`
      else reply = `Acknowledgment recorded for ${issue.id}.`
      recordCommand(core, identity, reply, issue, passSequence)
      return reply
    })
    .immediate()
}
