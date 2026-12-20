import type { Config } from "../config.ts"
import type { DatabaseConnection } from "../db/connection.ts"
import { singleLine } from "../notifications/message.ts"
import type { Hex } from "../types.ts"
import type { MonitorReadiness } from "./protocol.ts"

const monitorLabels = {
  evaluating: "Evaluating",
  offline: "Offline",
  synchronizing: "Synchronizing",
}
const numbers = new Intl.NumberFormat("en-US")
const statusBudget = 2800

export type MonitorActivity = MonitorReadiness | "restarting"

export function renderAgentStatus(
  core: DatabaseConnection,
  config: Config,
  monitors: ReadonlyMap<Hex, MonitorActivity>,
  blockedMonitors: ReadonlySet<Hex>,
  heading: readonly string[] = ["Agent Fellow status"],
) {
  const open = core.native
    .query<{ count: number }, []>(
      "SELECT count(*) AS count FROM incidents WHERE status='open'",
    )
    .get()
  const lines = [
    ...heading,
    `Governance mode · ${config.dryRun ? "Dry run" : "Live"}`,
    `Open incidents · ${numbers.format(open?.count ?? 0)}`,
  ]
  const issues = config.knownIssues
  if (issues.length) {
    const ids = issues.slice(0, 10).map(({ id }) => id)
    const more = issues.length - ids.length
    lines.push(
      `Known issues · ${ids.join(", ")}${more ? ` and ${more} more` : ""}`,
    )
  }
  lines.push("Use incidents, checks <chain> or help for details.", "", "Chains")
  let text = lines.join("\n")

  for (const [index, chain] of config.chains.entries()) {
    const { genesis, monitor, checks } = chain
    const activity = monitors.get(genesis)
    const status = activity === "restarting" ? undefined : activity?.status()
    const fields: string[] = []
    if (!monitor) fields.push("Monitor disabled")
    else if (blockedMonitors.has(genesis))
      fields.push("Blocked", "Checkpoint verification failed")
    else if (activity === "restarting") fields.push("Restarting")
    else if (status?.kind === "ready")
      fields.push(
        "Ready",
        `Best #${numbers.format(status.best)}`,
        `Finalized #${numbers.format(status.finalized)}`,
      )
    else
      fields.push(status ? monitorLabels[status.kind] : "Waiting for monitor")
    if (checks.length)
      fields.push(
        `${numbers.format(checks.length)} scheduled check${checks.length === 1 ? "" : "s"}`,
      )

    const line = `\n${index + 1}. ${singleLine(chain.label, 96)} — ${fields.join(" · ")}`
    if (text.length + line.length > statusBudget) {
      const remaining = config.chains.length - index
      return `${text}\n… ${remaining} more chain${remaining === 1 ? "" : "s"}`
    }
    text += line
  }
  return text
}
