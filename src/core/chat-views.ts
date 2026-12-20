import { and, eq, gte, isNotNull, isNull } from "drizzle-orm"
import type { Config } from "../config.ts"
import type { DatabaseConnection } from "../db/connection.ts"
import { latestCheckResult, recentCheckResults } from "../db/core-repository.ts"
import { incidents, observations } from "../db/core-schema.ts"
import { singleLine } from "../notifications/message.ts"
import type { Hex } from "../types.ts"
import {
  type ChatQuery,
  evaluatedForChat,
  isAcknowledged,
} from "./chat-commands.ts"
import { findKnownIssue } from "./known-issues.ts"
import { chatTextFilter } from "./log-forwarding.ts"
import type { ObservationResult } from "./observations.ts"

const pageSize = 6

function list<T>(
  title: string,
  command: string,
  page: number,
  rows: T[],
  render: (row: T) => string,
) {
  if (!rows.length)
    return page === 1 ? `${title} · none` : "No results on this page."
  const lines = rows.slice(0, pageSize).map((row) => `• ${render(row)}`)
  if (rows.length > pageSize) lines.push(`Next · ${command} ${page + 1}`)
  return [title, ...lines].join("\n")
}

function summary({ outcome, block, observedAt }: ObservationResult) {
  const status = outcome.kind === "evaluated" ? outcome.status : outcome.kind
  const time = new Date(observedAt).toJSON()
  return `${status} at #${block.number} · ${time ?? "time unavailable"}`
}

function issueStatus(core: DatabaseConnection, config: Config, id: string) {
  const issue = config.knownIssues.find((issue) => issue.id === id)
  if (!issue) return "Unknown issue."
  const frame = latestCheckResult(core, issue)
  let observation = "No verified check result available."
  if (frame) {
    const { outcome, block, revision } = frame
    const status = outcome.kind === "evaluated" ? outcome.status : outcome.kind
    observation = `Latest check result ${status} at #${block.number} ${block.hash} (revision ${revision}, result ${frame.id}).`
  }
  const status = issue.fingerprint
    ? frame && findKnownIssue(config.knownIssues, frame)?.id === issue.id
      ? "suppressed"
      : "awaiting a matching result"
    : isAcknowledged(core, issue)
      ? "acknowledged"
      : "unacknowledged"
  return `${issue.id} (${issue.checkId}, revision ${issue.revision}, ${issue.status}) is ${status}. ${observation}`
}

export function chatView(
  core: DatabaseConnection,
  config: Config,
  command: ChatQuery,
) {
  if (command.kind === "issue-status")
    return issueStatus(core, config, command.issueId)
  const offset = "page" in command ? (command.page - 1) * pageSize : 0
  const chainName = (genesis: Hex) => {
    const index = config.chains.findIndex((chain) => chain.genesis === genesis)
    const chain = config.chains[index]
    return chain ? `${index + 1}. ${singleLine(chain.label, 64)}` : genesis
  }
  if (command.kind === "issues") {
    const issues = config.knownIssues.slice(offset, offset + pageSize + 1)
    return list("Known issues", command.kind, command.page, issues, (issue) => {
      const state = issue.fingerprint
        ? "configured suppression"
        : isAcknowledged(core, issue)
          ? "acknowledged"
          : "unacknowledged"
      return `${issue.id} · ${chainName(issue.genesis)} · ${issue.checkId} · ${state}`
    })
  }
  if (command.kind === "incidents") {
    const rows = core.db
      .select({
        genesis: incidents.genesis,
        checkId: incidents.checkId,
        opening: observations.sequence,
      })
      .from(incidents)
      .innerJoin(
        observations,
        and(
          eq(observations.genesis, incidents.genesis),
          eq(observations.id, incidents.opening),
        ),
      )
      .where(eq(incidents.status, "open"))
      .orderBy(incidents.genesis, incidents.checkId)
      .limit(pageSize + 1)
      .offset(offset)
      .all()
    return list(
      "Open incidents · last evaluated finding",
      command.kind,
      command.page,
      rows,
      (row) => {
        const result = latestCheckResult(
          core,
          row,
          and(evaluatedForChat, gte(observations.sequence, row.opening)),
        )
        const issue = result && findKnownIssue(config.knownIssues, result)
        return `${chainName(row.genesis)} · ${row.checkId} · ${result ? summary(result) : "awaiting verification"}${issue ? ` · ${issue.id}` : ""}`
      },
    )
  }
  const chain = config.chains[command.chain - 1]
  if (!chain) return "Unknown chain. Use status for chain numbers."
  const checks = [...(chain.monitor?.invariants ?? []), ...chain.checks]
  const history = (check: (typeof checks)[number], limit: number) =>
    recentCheckResults(
      core,
      { genesis: chain.genesis, checkId: check.id },
      "revision" in check
        ? and(
            eq(observations.revision, check.revision),
            isNotNull(observations.scriptState),
          )
        : isNull(observations.scriptState),
      limit,
    )
  const name = chainName(chain.genesis)
  if (command.kind === "checks") {
    return list(
      `${name} · latest recorded checks`,
      `checks ${command.chain}`,
      command.page,
      checks.slice(offset, offset + pageSize + 1),
      (check) => {
        const [latest] = history(check, 1)
        return `${check.id}${"revision" in check ? " (scheduled)" : ""} · ${latest ? summary(latest) : "no verified result"}`
      },
    )
  }
  const check = checks.find((check) => check.id === command.checkId)
  if (!check) return `Unknown check. Use checks ${command.chain} for check IDs.`
  const rows = history(check, 5)
  const latest = rows[0]
  if (!latest) return `${name} · ${check.id} · no verified result`
  const issue = findKnownIssue(config.knownIssues, latest)
  const lines = [
    `${name} · ${check.id} · newest first`,
    ...rows.map((row) => `• ${summary(row)} · revision ${row.revision}`),
    `Latest block ${latest.block.hash}`,
    `Result ${latest.id}`,
  ]
  if ("runtime" in latest) {
    const { outcome } = latest
    const message = "reason" in outcome ? outcome.reason : outcome.message
    if (message) lines.push(chatTextFilter(config)(message))
  }
  if (issue) lines.push(`Known issue · status ${issue.id}`)
  return lines.join("\n")
}
