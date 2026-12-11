import { expect, test } from "bun:test"
import { abortable } from "../../src/chain/rpc.ts"
import { validateConfig } from "../../src/config.ts"
import { LogForwarder } from "../../src/core/log-forwarding.ts"

const genesis = `0x${"ab".repeat(32)}` as const
const tokenEnv = "AGENT_FELLOW_FIXTURE_LOG_CREDENTIAL"
const input = {
  chains: [{ genesis, rpc: "ws://fixture", label: "Fixture" }],
  chatProviders: [{ id: "ops", kind: "slack", botTokenEnv: tokenEnv }],
  notifications: [{ id: "logs", providerId: "ops", destination: "slack:C123" }],
}
const route = {
  notificationId: "logs",
  minLevel: "warn",
  sources: ["core", "monitor"],
  chainGenesis: genesis,
  batchIntervalMs: 10,
  maxMessagesPerMinute: 60,
  maxBufferedRecords: 2,
}

test("log forwarding is opt-in and validates the route and rate", () => {
  expect(validateConfig(input, ".").logForwarding).toEqual([])
  expect(() =>
    validateConfig(
      { ...input, logForwarding: [{ ...route, notificationId: "missing" }] },
      ".",
    ),
  ).toThrowErrorMatchingInlineSnapshot(
    `"Unknown notification at logForwarding.0.notificationId"`,
  )
  expect(() =>
    validateConfig(
      { ...input, logForwarding: [{ ...route, maxMessagesPerMinute: 0 }] },
      ".",
    ),
  ).toThrowErrorMatchingInlineSnapshot(
    `"Invalid configuration at logForwarding.0.maxMessagesPerMinute"`,
  )
})

test("forwarding filters, bounds and sanitizes a batch, then rate limits after a failed send", async () => {
  const previous = process.env[tokenEnv]
  process.env[tokenEnv] = "fixture-secret"
  const stop = new AbortController()
  const first = Promise.withResolvers<void>()
  const second = Promise.withResolvers<void>()
  const sends: { id: string; text: string; at: number }[] = []
  const config = validateConfig({ ...input, logForwarding: [route] }, ".")
  const forwarder = new LogForwarder(config, async (id, text) => {
    sends.push({ id, text, at: performance.now() })
    if (sends.length === 1) {
      first.resolve()
      return false
    }
    second.resolve()
    return true
  })
  const line = (msg: string, level = 40, chain = genesis) =>
    JSON.stringify({
      msg,
      level,
      time: 0,
      genesis: chain,
      err: { stack: "private stack" },
      token: "another secret",
    })
  forwarder.record("core", line("below level", 30))
  forwarder.record("core", line("other chain", 50, `0x${"ba".repeat(32)}`))
  forwarder.record(
    "core",
    line("Token fixture-secret @ops\nhttps://example.test/path"),
  )
  forwarder.record(
    "monitor",
    line("Monitor warning", 40, `0x${"ba".repeat(32)}`),
    genesis,
  )
  forwarder.record("monitor", line("overflow"), genesis)
  const task = forwarder.run(stop.signal)
  const deadline = AbortSignal.timeout(3000)
  try {
    await abortable(first.promise, deadline)
    await Promise.resolve()
    forwarder.record("core", line("Later warning"))
    await abortable(second.promise, deadline)
    const [a, b] = sends
    if (!a || !b) throw new Error("Expected two log sends")
    expect(a.id).toBe("logs")
    expect(a.text).toBe(
      [
        `1970-01-01T00:00:00.000Z warn core ${genesis} Token [redacted] ＠ops [url]`,
        `1970-01-01T00:00:00.000Z warn monitor ${genesis} Monitor warning`,
      ].join("\n"),
    )
    expect(b.at - a.at).toBeGreaterThanOrEqual(999)
    expect(b.text).toBe(
      `1970-01-01T00:00:00.000Z warn core ${genesis} Later warning`,
    )
  } finally {
    stop.abort()
    await task
    if (previous === undefined) delete process.env[tokenEnv]
    else process.env[tokenEnv] = previous
  }
})
