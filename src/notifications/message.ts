import type { NotificationDelivery } from "./protocol.ts"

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

export function renderNotification(delivery: NotificationDelivery) {
  const { notice } = delivery
  if (notice.kind === "event") {
    function dot(plancks: string) {
      const padded = plancks.padStart(11, "0")
      const fraction = padded.slice(-10).replace(/0+$/, "")
      return fraction
        ? `${padded.slice(0, -10)}.${fraction}`
        : padded.slice(0, -10)
    }
    const title =
      notice.change === "orphaned"
        ? "DOT transfer orphaned"
        : notice.change === "reinstated"
          ? "DOT transfer reinstated"
          : "Large DOT transfer"
    const lines = [
      title,
      `${singleLine(delivery.label, 96)} ${delivery.genesis}`,
      `${dot(notice.transfer.amount)} DOT (minimum ${dot(notice.minimum)} DOT)`,
      `From ${singleLine(notice.transfer.from, 64)} to ${singleLine(notice.transfer.to, 64)}`,
      `Observed block ${blockLabel(notice.source)}`,
      `Event ${notice.transfer.index}${notice.transfer.phase.type === "ApplyExtrinsic" ? `, extrinsic ${notice.transfer.phase.value}` : ""}`,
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
