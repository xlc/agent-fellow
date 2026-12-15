import type { NativeTransfer } from "../chain/event-evidence.ts"
import type { EventNotice, NotificationDelivery } from "./protocol.ts"

export const ackActionId = "a"
export const ackLabel = "Acknowledge known issue"

const singleLine = (s: string, limit: number) =>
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

const baseUnits = (amount: string) => `${amount} base units`

function transferDetails(
  transfer: NativeTransfer,
  source: EventNotice["source"],
  threshold: string,
  formatAmount: (amount: string) => string,
) {
  return [
    `${formatAmount(transfer.amount)} (${threshold})`,
    `From ${singleLine(transfer.from, 64)} to ${singleLine(transfer.to, 64)}`,
    `Observed block ${blockLabel(source)}`,
    `Event ${transfer.index}${transfer.phase.type === "ApplyExtrinsic" ? `, extrinsic ${transfer.phase.value}` : ""}`,
  ]
}

function eventDetails(notice: EventNotice) {
  const { source, change } = notice
  if ("transfer" in notice) {
    return {
      title:
        change === "initial" ? "Large DOT transfer" : `DOT transfer ${change}`,
      lines: transferDetails(
        notice.transfer,
        source,
        `minimum ${dot(notice.minimum)}`,
        dot,
      ),
    }
  }
  const { outlier } = notice
  if (outlier.kind === "balance-decrease") {
    const title = "Native balance decrease"
    const amount = BigInt(outlier.before) - BigInt(outlier.after)
    return {
      title: change === "initial" ? title : `${title} ${change}`,
      lines: [
        `Account ${singleLine(outlier.account, 256)}`,
        `Free plus reserved changed from ${outlier.before} to ${baseUnits(outlier.after)}`,
        `Decrease ${baseUnits(amount.toString())} (minimum ${baseUnits(outlier.minimum)})`,
        `Observed block ${blockLabel(source)}`,
      ],
    }
  }
  const burst = outlier.kind === "balance-burst"
  const name = burst
    ? "Native balance activity burst"
    : "Native balance change outlier"
  const lines = burst
    ? [
        `Blocks #${outlier.scoringStart}–#${source.number}`,
        `Account balance changes ${outlier.count.value} (cutoff ${outlier.count.cutoff})`,
        `Total decreases ${baseUnits(outlier.decreases.value)} (cutoff ${baseUnits(outlier.decreases.cutoff)})`,
        `Observed block ${blockLabel(source)}`,
      ]
    : [
        `Account ${singleLine(outlier.account, 256)}`,
        `Balance changed from ${outlier.before} to ${baseUnits(outlier.after)}`,
        `Magnitude cutoff ${baseUnits(outlier.size.cutoff)}`,
        `Observed block ${blockLabel(source)}`,
      ]
  lines.push(
    `Baseline #${outlier.baseline.start}–#${outlier.baseline.end.number}`,
  )
  return { title: change === "initial" ? name : `${name} ${change}`, lines }
}

export function renderNotification(delivery: NotificationDelivery) {
  const { notice } = delivery
  if (notice.kind === "event") {
    const details = eventDetails(notice)
    const lines = [
      details.title,
      `${singleLine(delivery.label, 96)} ${delivery.genesis}`,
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
    `${singleLine(delivery.label, 96)} ${delivery.genesis}`,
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
