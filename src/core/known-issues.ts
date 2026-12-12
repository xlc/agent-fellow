import { stderr } from "node:process"
import type { Config, KnownIssue } from "../config.ts"
import { createLogger } from "../logger.ts"
import type { ResultFrame } from "./protocol.ts"

const reportIntervalMs = 3_600_000

export function matchesIssueScope(
  issue: KnownIssue,
  { genesis, checkId, revision, outcome }: ResultFrame,
) {
  return (
    outcome.kind === "evaluated" &&
    issue.genesis === genesis &&
    issue.checkId === checkId &&
    issue.revision === revision &&
    issue.status === outcome.status
  )
}

export function matchingSuppression(
  issues: readonly KnownIssue[],
  frame: ResultFrame,
) {
  const { outcome } = frame
  if (
    outcome.kind !== "evaluated" ||
    outcome.status === "ok" ||
    outcome.fingerprint === undefined
  )
    return
  return issues.find(
    (issue) =>
      issue.fingerprint === outcome.fingerprint &&
      matchesIssueScope(issue, frame),
  )
}

export class KnownIssueReporter {
  readonly #lastReported = new Map<string, { resultId: string; at: number }>()

  constructor(
    private readonly config: Pick<Config, "knownIssues" | "freshnessMs">,
    private readonly log = createLogger(stderr),
    private readonly monotonicNow = () => performance.now(),
  ) {}

  report(frame: ResultFrame, now = Date.now()) {
    const age = now - frame.observedAt
    if (age < 0 || age > this.config.freshnessMs) return
    const issue = matchingSuppression(this.config.knownIssues, frame)
    if (!issue) return
    const elapsed = this.monotonicNow()
    const last = this.#lastReported.get(issue.id)
    if (
      last &&
      (last.resultId === frame.id || elapsed - last.at < reportIntervalMs)
    )
      return
    this.#lastReported.set(issue.id, { resultId: frame.id, at: elapsed })
    this.log.info(
      {
        issueId: issue.id,
        genesis: frame.genesis,
        checkId: frame.checkId,
        revision: frame.revision,
        severity: issue.status,
        block: frame.block,
        resultId: frame.id,
      },
      "Known issue persists",
    )
  }
}
