import type { EventNotice, NotificationDelivery } from "./protocol.ts"

export const ackActionId = "a"
export const ackLabel = "Acknowledge known issue"

export const singleLine = (s: string, limit: number) =>
  s
    .slice(0, limit)
    .replaceAll("\0", "�")
    .replace(/\s+/gu, " ")
    .replaceAll("@", "＠")
    .toWellFormed()
const blockLabel = (block: { number: number; hash: string }) =>
  `#${block.number} ${block.hash}`

function dot(plancks: string) {
  const padded = plancks.padStart(11, "0")
  const fraction = padded.slice(-10).replace(/0+$/, "")
  const whole = padded.slice(0, -10)
  return `${fraction ? `${whole}.${fraction}` : whole} DOT`
}

const baseUnits = (amount: string | bigint) => `${amount} base units`

function eventDetails(notice: EventNotice) {
  const { source, change } = notice
  const observed = `Observed block ${blockLabel(source)}`
  if ("transfer" in notice) {
    const { amount, from, to, index, phase } = notice.transfer
    return {
      title:
        change === "initial" ? "Large DOT transfer" : `DOT transfer ${change}`,
      lines: [
        `${dot(amount)} (minimum ${dot(notice.minimum)})`,
        `From ${singleLine(from, 64)} to ${singleLine(to, 64)}`,
        observed,
        phase.type === "ApplyExtrinsic"
          ? `Event ${index}, extrinsic ${phase.value}`
          : `Event ${index}`,
      ],
    }
  }
  const { outlier } = notice
  const suffix = change === "initial" ? "" : ` ${change}`
  if (outlier.kind === "balance-decrease") {
    const amount = BigInt(outlier.before) - BigInt(outlier.after)
    return {
      title: `Native balance decrease${suffix}`,
      lines: [
        `Account ${singleLine(outlier.account, 256)}`,
        `Free plus reserved changed from ${outlier.before} to ${baseUnits(outlier.after)}`,
        `Decrease ${baseUnits(amount)} (minimum ${baseUnits(outlier.minimum)})`,
        observed,
      ],
    }
  }
  const baseline = `Baseline #${outlier.baseline.start}–#${outlier.baseline.end.number}`
  if (outlier.kind === "balance-burst") {
    return {
      title: `Native balance activity burst${suffix}`,
      lines: [
        `Blocks #${outlier.scoringStart}–#${source.number}`,
        `Account balance changes ${outlier.count.value} (cutoff ${outlier.count.cutoff})`,
        `Total decreases ${baseUnits(outlier.decreases.value)} (cutoff ${baseUnits(outlier.decreases.cutoff)})`,
        observed,
        baseline,
      ],
    }
  }
  return {
    title: `Native balance change outlier${suffix}`,
    lines: [
      `Account ${singleLine(outlier.account, 256)}`,
      `Balance changed from ${outlier.before} to ${baseUnits(outlier.after)}`,
      `Magnitude cutoff ${baseUnits(outlier.size.cutoff)}`,
      observed,
      baseline,
    ],
  }
}

export function renderNotification(delivery: NotificationDelivery) {
  const { notice } = delivery
  const chain = `${singleLine(delivery.label, 96)} ${delivery.genesis}`
  if (notice.kind === "event") {
    const details = eventDetails(notice)
    const lines = [
      details.title,
      chain,
      ...details.lines,
      `Branch ${notice.branch === "selected" ? "provisional" : notice.branch}`,
      `Delivery ${delivery.deliveryId}`,
    ]
    if (notice.originalDeliveryId)
      lines.push(`Original delivery ${notice.originalDeliveryId}`)
    return lines.join("\n")
  }
  const title =
    notice.kind === "correction"
      ? "Fork correction"
      : `Invariant ${notice.status}${notice.isRepeated ? " reminder" : ""}`
  const lines = [
    title,
    chain,
    `Check ${delivery.checkId} (revision ${delivery.revision})`,
    `Observed block ${blockLabel(notice.block)}`,
    `Result ${notice.resultId}`,
    `Incident ${delivery.incidentId}`,
    `Delivery ${delivery.deliveryId}`,
  ]
  const branch = notice.kind === "correction" ? notice : notice.branch
  if (branch.kind === "provisional") lines.push("Branch provisional")
  else
    lines.push(
      `Observed block orphaned. Replacement ${blockLabel(branch.replacement)}`,
    )
  if (notice.kind === "correction")
    lines.push(`Original delivery ${notice.originalDeliveryId}`)
  else lines.push(singleLine(notice.message, 1200))
  return lines.join("\n")
}
