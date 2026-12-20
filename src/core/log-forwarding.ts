import { stderr } from "node:process"
import { setTimeout as sleep } from "node:timers/promises"
import { z } from "zod"
import { type Config, providerCredentialKeys } from "../config.ts"
import { createLogger } from "../logger.ts"
import { type Hex, hashSchema } from "../types.ts"

const levels = { debug: 20, info: 30, warn: 40, error: 50, fatal: 60 } as const
const names = new Map<number, string>(
  Object.entries(levels).map(([name, value]) => [value, name]),
)
const record = z.object({
  level: z.number(),
  time: z.int().nonnegative().max(8_640_000_000_000_000),
  msg: z.string(),
  genesis: hashSchema.optional(),
})
const log = createLogger(stderr)
const maxBatchLength = 1800
type Source = "core" | "monitor"
type Send = (
  notificationId: string,
  text: string,
  signal: AbortSignal,
) => Promise<boolean | undefined>

function readRecord(line: string) {
  if (line.length > 16_384) return
  try {
    const parsed = record.safeParse(JSON.parse(line))
    if (parsed.success) return parsed.data
  } catch {
    // Child diagnostics can also contain plain text.
  }
}

export function chatTextFilter(config: Config) {
  const keys = config.chatProviders.flatMap(providerCredentialKeys)
  for (const chain of config.chains) {
    const signer = chain.governance?.signer
    if (signer) keys.push(signer.secretEnv)
  }
  const secrets = keys
    .flatMap((key) => (process.env[key] ? [process.env[key]] : []))
    .sort((first, second) => second.length - first.length)
  return (message: string) => {
    for (const secret of secrets)
      message = message.replaceAll(secret, "[redacted]")
    return message
      .replace(/\b(?:https?|wss?):\/\/[^\s]+/giu, "[url]")
      .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ")
      .replaceAll("@", "＠")
      .slice(0, 280)
      .toWellFormed()
  }
}

export class LogForwarder {
  readonly #queues
  readonly #filter

  constructor(
    config: Config,
    private readonly send: Send,
  ) {
    this.#queues = config.logForwarding.map((route) => ({
      route,
      lines: [] as string[],
      dropped: 0,
    }))
    this.#filter = chatTextFilter(config)
  }

  record(source: Source, line: string, chain?: Hex) {
    const entry = readRecord(line)
    if (!entry) return
    const name = names.get(entry.level)
    if (!name) return
    const genesis = chain ?? entry.genesis
    const message = this.#filter(entry.msg)
    const formatted = `${new Date(entry.time).toISOString()} ${name} ${source}${genesis ? ` ${genesis}` : ""} ${message}`
    for (const queue of this.#queues) {
      const { route, lines } = queue
      if (
        entry.level < levels[route.minLevel] ||
        !route.sources.includes(source)
      )
        continue
      if (route.chainGenesis && route.chainGenesis !== genesis) continue
      if (lines.length < route.maxBufferedRecords) lines.push(formatted)
      else queue.dropped++
    }
  }

  async run(signal: AbortSignal) {
    await Promise.all(
      this.#queues.map(async (queue) => {
        const { route, lines } = queue
        const minGap = Math.ceil(60_000 / route.maxMessagesPerMinute)
        let lastSend = -Infinity
        while (!signal.aborted) {
          const delay = Math.max(
            route.batchIntervalMs,
            lastSend + minGap - performance.now(),
          )
          await sleep(Math.ceil(delay), undefined, { signal }).catch(() => {})
          if (signal.aborted) return
          if (queue.dropped) {
            log.warn(
              { notificationId: route.notificationId, dropped: queue.dropped },
              "Chat log buffer dropped records",
            )
            queue.dropped = 0
          }
          let count = 0
          let length = 0
          for (const line of lines) {
            if (length + line.length + 1 > maxBatchLength) break
            count++
            length += line.length + 1
          }
          if (!count) continue
          let delivered: boolean | undefined
          const started = performance.now()
          try {
            delivered = await this.send(
              route.notificationId,
              lines.slice(0, count).join("\n"),
              signal,
            )
          } catch {
            if (signal.aborted) return
            delivered = false
          }
          if (delivered === undefined) continue
          lastSend = started
          lines.splice(0, count)
          if (!delivered)
            log.warn(
              { notificationId: route.notificationId },
              "Chat log forwarding failed",
            )
        }
      }),
    )
  }
}
