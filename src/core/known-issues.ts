import { stderr } from "node:process"
import type { Config, KnownIssue } from "../config.ts"
import { createLogger } from "../logger.ts"
import type { Hex } from "../types.ts"
import type { ObservationResult } from "./observations.ts"

type IssueResult = Pick<
  ObservationResult,
  "genesis" | "checkId" | "revision"
> & {
  outcome: {
    kind: ObservationResult["outcome"]["kind"]
    status?: KnownIssue["status"] | "ok" | null
    fingerprint?: Hex | null
  }
}

const reportIntervalMs = 3_600_000

export function findKnownIssue(
  issues: readonly KnownIssue[],
  { genesis, checkId, revision, outcome }: IssueResult,
) {
  if (
    outcome.kind !== "evaluated" ||
    outcome.status == null ||
    outcome.status === "ok"
  )
    return
  return issues.find(
    (issue) =>
      issue.genesis === genesis &&
      issue.checkId === checkId &&
      issue.revision === revision &&
      issue.status === outcome.status &&
      (issue.fingerprint === undefined ||
        issue.fingerprint === outcome.fingerprint),
  )
}

export function hasConfiguredSuppression(
  issues: readonly KnownIssue[],
  frame: ObservationResult,
) {
  return findKnownIssue(issues, frame)?.fingerprint !== undefined
}

export class KnownIssueReporter {
  readonly #lastReported = new Map<string, { resultId: string; at: number }>()

  constructor(
    private readonly config: Pick<Config, "knownIssues" | "freshnessMs">,
    private readonly log = createLogger(stderr),
    private readonly monotonicNow = () => performance.now(),
  ) {}

  report(frame: ObservationResult, now = Date.now()) {
    const age = now - frame.observedAt
    if (age < 0 || age > this.config.freshnessMs) return
    const issue = findKnownIssue(this.config.knownIssues, frame)
    if (issue?.fingerprint === undefined) return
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
