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
