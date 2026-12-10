export const slackChannelId = /^[CGD][A-Z0-9]+$/

export function slackChannel(destination: string) {
  const id = destination.slice("slack:".length)
  return destination.startsWith("slack:") && slackChannelId.test(id)
    ? id
    : undefined
}

export function telegramDestination(destination: string) {
  const match = /^telegram:-?[1-9]\d*(?::([1-9]\d*))?$/.exec(destination)
  return !!match && (!match[1] || Number.isSafeInteger(Number(match[1])))
}

export function matrixRoom(destination: string) {
  return /^matrix:(![^\s/]+)$/.exec(destination)?.[1]
}

export function matrixBaseUrl(value: string) {
  const url = URL.parse(value)
  if (!url || url.username || url.password || url.search || url.hash) return
  if (url.protocol === "https:") return url.href.replace(/\/+$/, "")
  if (
    url.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  )
    return url.href.replace(/\/+$/, "")
}

export function validateChatDestination(kind: string, destination: string) {
  switch (kind) {
    case "script":
      return true
    case "slack":
      return slackChannel(destination) !== undefined
    case "telegram":
      return telegramDestination(destination)
    case "matrix":
      return matrixRoom(destination) !== undefined
    default:
      return false
  }
}
