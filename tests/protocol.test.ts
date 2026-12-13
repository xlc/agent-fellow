import { expect, test } from "bun:test"
import { monitorConfig, validateConfig } from "../src/config.ts"
import {
  type CoreFrame,
  type DurableFrame,
  decodeMonitorReceipt,
  type EventFrame,
  encodeFrame,
  type MonitorFrame,
  MonitorReadiness,
  PROTOCOL_VERSION,
  ProtocolError,
  readCoreFrames,
  readMonitorFrames,
  receiveMonitor,
} from "../src/core/protocol.ts"
import {
  genesis,
  monitorReplayFixture,
  observedAt,
  otherGenesis,
} from "./fixtures/monitor-replay.ts"

const version = PROTOCOL_VERSION
const {
  oldResult,
  result,
  ready,
  heartbeat,
  syncing,
  replacement,
  correction,
  replacementReady,
} = monitorReplayFixture()

async function* chunks(...values: Uint8Array[]) {
  yield* values
}

async function collect<T>(frames: AsyncIterable<T>) {
  const received = []
  for await (const frame of frames) received.push(frame)
  return received
}

test("monitor frames round-trip all outcomes across split UTF-8 and combined input", async () => {
  const frames: MonitorFrame[] = [
    {
      ...result,
      outcome: {
        kind: "evaluated",
        status: "error",
        message: "Mismatch Δ",
        details: { balances: [{ actual: "1", expected: "2" }], total: 1 },
      },
    },
    {
      ...result,
      branch: null,
      outcome: { kind: "deferred", migrationId: "m", reason: "In progress" },
    },
    replacement,
    {
      ...result,
      runtime: null,
      branch: null,
      outcome: { kind: "execution-error", message: "Failed" },
    },
    correction,
    ready,
    heartbeat,
  ]
  const stream = Buffer.concat(frames.map((frame) => encodeFrame(frame)))
  const utf8 = stream.indexOf(Buffer.from("Δ"))
  expect(utf8).toBeGreaterThan(0)
  expect(
    await collect(
      readMonitorFrames(
        chunks(stream.subarray(0, utf8 + 1), stream.subarray(utf8 + 1)),
        genesis,
      ),
    ),
  ).toEqual(frames)
})

test("a durable event can advance receipt ordering without changing accounting readiness", () => {
  const session = new MonitorReadiness(genesis, 100, 100, () => 0)
  const event: EventFrame = {
    kind: "event",
    version,
    genesis,
    id: "event-a",
    sequence: result.sequence + 1,
    block: result.block,
    source: result.block,
    live: true,
    branch: "selected",
    minimum: "10",
    transfer: {
      index: 0,
      phase: { type: "Initialization" },
      from: "Alice",
      to: "Bob",
      amount: "10",
    },
  }
  session.observe(result)
  session.observe(ready)
  const canPause = () =>
    session.allowsAccountingViolation(
      result,
      result.checkId,
      result.revision,
      10,
      result.observedAt,
    )
  expect(canPause()).toBe(true)
  const received = decodeMonitorReceipt(encodeFrame(event), genesis)
  expect(received).toEqual(event)
  session.observe(received)
  expect(canPause()).toBe(true)
  expect(session.canSendEventNotices()).toBe(true)
  session.observe(syncing)
  session.observe(received)
  expect(canPause()).toBe(false)
  expect(session.canSendEventNotices()).toBe(false)
})

test("core frames require init first and bind ACKs and shutdown to its genesis", async () => {
  const config = validateConfig(
    {
      chains: [
        {
          genesis,
          rpc: "ws://localhost:9944",
          label: "fixture",
          monitor: {
            invariants: [
              { module: "fixture.ts", checks: [{ id: "issuance" }] },
            ],
          },
          governance: {
            track: 0,
            proxyFor: "test",
            signer: { secretEnv: "TEST_SIGNING_KEY" },
          },
        },
      ],
    },
    "/fixture",
  )
  const [chain] = config.chains
  if (!chain) throw new Error("Missing chain")
  const init: CoreFrame = {
    kind: "init",
    version,
    genesis,
    config: monitorConfig(config, chain),
  }
  const ack: CoreFrame = { kind: "ack", version, genesis, id: result.id }
  const shutdown: CoreFrame = { kind: "shutdown", version, genesis }
  let readAfterShutdown = false
  async function* stillOpenCorePipe() {
    yield encodeFrame(init)
    yield encodeFrame(shutdown)
    readAfterShutdown = true
  }
  expect(await collect(readCoreFrames(stillOpenCorePipe()))).toEqual([
    init,
    shutdown,
  ])
  expect(readAfterShutdown).toBe(false)
  expect(JSON.parse(Buffer.from(encodeFrame(init)).toString())).toMatchSnapshot(
    "monitor init",
  )
  expect(
    await collect(
      readCoreFrames(
        chunks(encodeFrame(init), encodeFrame(ack), encodeFrame(shutdown)),
      ),
    ),
  ).toEqual([init, ack, shutdown])
  await expect(
    collect(readCoreFrames(chunks(encodeFrame(ack)))),
  ).rejects.toMatchObject({ reason: "unexpected-frame" })
  await expect(
    collect(readCoreFrames(chunks(encodeFrame(init), encodeFrame(init)))),
  ).rejects.toMatchObject({
    reason: "unexpected-frame",
  })
  await expect(
    collect(
      readCoreFrames(
        chunks(
          encodeFrame(init),
          encodeFrame({ ...ack, genesis: otherGenesis }),
        ),
      ),
    ),
  ).rejects.toMatchObject({ reason: "wrong-genesis" })
})

test("monitor decoder fails with a bounded diagnostic on invalid data", async () => {
  const invalid: [string, string][] = [
    ["{broken:private:fixture-secret}\n", "invalid-json"],
    [
      `${JSON.stringify({ ...heartbeat, version: 9 })}\n`,
      "incompatible-version",
    ],
    [
      `${JSON.stringify({ ...heartbeat, genesis: otherGenesis })}\n`,
      "wrong-genesis",
    ],
    [
      `${JSON.stringify({ ...heartbeat, kind: "ack", id: "example" })}\n`,
      "invalid-payload",
    ],
    [`${JSON.stringify({ ...result, sequence: -1 })}\n`, "invalid-payload"],
    [`${JSON.stringify({ ...result, runtime: null })}\n`, "invalid-payload"],
    [JSON.stringify(heartbeat), "truncated-frame"],
  ]
  for (const [wire, reason] of invalid) {
    await expect(
      collect(readMonitorFrames(chunks(Buffer.from(wire)), genesis)),
    ).rejects.toMatchObject({ reason })
  }
  await expect(
    collect(readMonitorFrames(chunks(Uint8Array.of(255, 10)), genesis)),
  ).rejects.toMatchObject({
    reason: "invalid-json",
  })
  const bytes = encodeFrame(heartbeat)
  expect(
    await collect(readMonitorFrames(chunks(bytes), genesis, bytes.length - 1)),
  ).toEqual([heartbeat])
  await expect(
    collect(
      readMonitorFrames(
        chunks(bytes.subarray(0, 3), bytes),
        genesis,
        bytes.length - 1,
      ),
    ),
  ).rejects.toMatchObject({ reason: "frame-too-large" })
  expect(() => encodeFrame(heartbeat, 5)).toThrow(ProtocolError)
})

test("a stored receipt contains one durable frame for its monitor", () => {
  const bytes = encodeFrame(result)
  expect(decodeMonitorReceipt(bytes, genesis)).toEqual(result)
  expect(() => decodeMonitorReceipt(bytes, otherGenesis)).toThrow(
    new ProtocolError("wrong-genesis"),
  )
  expect(() => decodeMonitorReceipt(bytes.subarray(0, -1), genesis)).toThrow(
    new ProtocolError("truncated-frame"),
  )
  expect(() =>
    decodeMonitorReceipt(Buffer.concat([bytes, bytes]), genesis),
  ).toThrow(new ProtocolError("unexpected-frame"))
  expect(() => decodeMonitorReceipt(encodeFrame(heartbeat), genesis)).toThrow(
    new ProtocolError("unexpected-frame"),
  )
})

test("durable replay is processed before readiness and fork correction survives ineligibility", async () => {
  const readiness = new MonitorReadiness(genesis, 100, 500, () => 0)
  const firstReceipt = Promise.withResolvers<void>()
  const firstFrame = Promise.withResolvers<void>()
  const acked: string[] = []
  const durable = new Map<string, DurableFrame>()
  const corrected: string[] = []
  const eligible = (frame: typeof result, revision = "2") =>
    readiness.allowsAccountingViolation(
      frame,
      "issuance",
      revision,
      200,
      observedAt,
    )
  let observedStatus = 0
  const received = receiveMonitor(
    chunks(
      Buffer.concat(
        [
          oldResult,
          result,
          ready,
          oldResult,
          syncing,
          correction,
          replacement,
          replacementReady,
        ].map((frame) => encodeFrame(frame)),
      ),
    ),
    readiness,
    {
      async record(frame) {
        if (durable.size === 0) {
          firstFrame.resolve()
          await firstReceipt.promise
        }
        if (durable.has(frame.id)) return
        durable.set(frame.id, frame)
        if (frame.kind === "correction") {
          expect(eligible(result)).toBe(false)
          corrected.push(frame.orphanedResultId)
        }
      },
      async ack(frame) {
        expect(durable.has(frame.id)).toBe(true)
        acked.push(frame.id)
      },
      onStatus() {
        observedStatus++
        if (observedStatus === 1) {
          expect(eligible(result)).toBe(true)
          expect(eligible(oldResult, "1")).toBe(false)
        }
        if (observedStatus === 3) {
          expect(eligible(replacement)).toBe(false)
        }
      },
    },
  )
  await firstFrame.promise
  expect(observedStatus).toBe(0)
  expect(acked).toEqual([])
  expect(eligible(result)).toBe(false)
  firstReceipt.resolve()
  await expect(received).rejects.toMatchObject({ reason: "session-closed" })
  expect(acked).toEqual([
    oldResult.id,
    result.id,
    oldResult.id,
    correction.id,
    replacement.id,
  ])
  expect(corrected).toEqual([result.id])
  expect(durable.size).toBe(4)
  expect(observedStatus).toBe(3)
  expect(eligible(result)).toBe(false)
})

test("heartbeats preserve session liveness but cannot renew any result or another chain", () => {
  let elapsed = 0
  const readiness = new MonitorReadiness(genesis, 100, 500, () => elapsed)
  const independent = new MonitorReadiness(
    otherGenesis,
    1000,
    500,
    () => elapsed,
  )
  const otherResult: typeof result = { ...result, genesis: otherGenesis }
  expect(ready.kind).toBe("health")
  independent.observe({ ...ready, genesis: otherGenesis })
  readiness.observe(ready)
  expect(
    readiness.allowsAccountingViolation(
      result,
      "issuance",
      "2",
      30,
      observedAt - 1,
    ),
  ).toBe(false)
  expect(
    readiness.allowsAccountingViolation(
      result,
      "issuance",
      "wrong",
      30,
      observedAt,
    ),
  ).toBe(false)
  elapsed = 90
  readiness.observe(heartbeat)
  expect(
    readiness.allowsAccountingViolation(
      result,
      "issuance",
      "2",
      30,
      observedAt + 31,
    ),
  ).toBe(false)
  expect(
    readiness.allowsAccountingViolation(
      result,
      "issuance",
      "2",
      30,
      observedAt + 30,
    ),
  ).toBe(true)
  elapsed = 190
  expect(readiness.canSendEventNotices()).toBe(false)
  readiness.observe(heartbeat)
  readiness.observe(ready)
  expect(
    readiness.allowsAccountingViolation(
      result,
      "issuance",
      "2",
      30,
      observedAt,
    ),
  ).toBe(false)
  expect(
    independent.allowsAccountingViolation(
      otherResult,
      "issuance",
      "2",
      30,
      observedAt,
    ),
  ).toBe(true)
  expect(
    independent.allowsAccountingViolation(
      result,
      "issuance",
      "2",
      30,
      observedAt,
    ),
  ).toBe(false)
})

test("a failed correction receipt closes readiness and leaves its frame unacknowledged", async () => {
  const readiness = new MonitorReadiness(genesis, 100, 500, () => 0)
  readiness.observe(ready)
  const eligible = () =>
    readiness.allowsAccountingViolation(result, "issuance", "2", 30, observedAt)
  expect(eligible()).toBe(true)
  const acked: string[] = []
  await expect(
    receiveMonitor(chunks(encodeFrame(correction)), readiness, {
      async record() {
        expect(eligible()).toBe(false)
        throw new Error("Receipt failed")
      },
      async ack(frame) {
        acked.push(frame.id)
      },
      onStatus() {},
    }),
  ).rejects.toThrowErrorMatchingSnapshot()
  expect(acked).toEqual([])
  expect(eligible()).toBe(false)
})

test("stale and conflicting ready checkpoints cannot authorize a previously observed violation", () => {
  const readiness = new MonitorReadiness(genesis, 100, 500, () => 0)
  readiness.observe(ready)
  readiness.observe(correction)
  expect(() => readiness.observe(ready)).toThrowErrorMatchingSnapshot()
  readiness.observe(replacementReady)
  expect(
    readiness.allowsAccountingViolation(
      result,
      "issuance",
      "2",
      30,
      observedAt,
    ),
  ).toBe(false)

  const conflicting = new MonitorReadiness(genesis, 100, 500, () => 0)
  conflicting.observe(result)
  expect(() =>
    conflicting.observe({
      kind: "health",
      version,
      genesis,
      state: {
        kind: "ready",
        sequence: result.sequence,
        block: replacement.block,
        finalized: replacement.block,
      },
    }),
  ).toThrowErrorMatchingSnapshot()
  expect(
    conflicting.allowsAccountingViolation(
      result,
      "issuance",
      "2",
      30,
      observedAt,
    ),
  ).toBe(false)
})

test.each([
  { bytes: encodeFrame(oldResult), message: "Broken ACK pipe" },
  { bytes: Buffer.from("{broken}\n"), message: "invalid-json" },
])(
  "failure ($message) revokes readiness before transport cleanup",
  async ({ bytes }) => {
    const readiness = new MonitorReadiness(genesis, 100, 500, () => 0)
    const closing = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    async function* delayedCleanup() {
      try {
        yield bytes
      } finally {
        closing.resolve()
        await release.promise
      }
    }
    readiness.observe(ready)
    const received = receiveMonitor(delayedCleanup(), readiness, {
      record() {},
      async ack() {
        throw new Error("Broken ACK pipe")
      },
      onStatus() {},
    })
    await closing.promise
    try {
      expect(
        readiness.allowsAccountingViolation(
          result,
          "issuance",
          "2",
          30,
          observedAt,
        ),
      ).toBe(false)
    } finally {
      release.resolve()
      await expect(received).rejects.toThrowErrorMatchingSnapshot()
    }
  },
)

test("a descendant run retains fresh evidence until liveness lapses, without extending its run deadline", () => {
  let now = 0
  const session = new MonitorReadiness(genesis, 10, 50, () => now)
  const evaluation = { version, genesis, kind: "evaluation" } as const
  const eligible = () =>
    session.allowsAccountingViolation(result, "issuance", "2", 30, observedAt)
  session.observe(ready)
  session.observe({ ...evaluation, phase: "started" })
  expect(eligible()).toBe(true)
  expect(session.canSendEventNotices()).toBe(false)
  now = 8
  session.observe(heartbeat)
  expect(eligible()).toBe(true)
  session.observe({ ...evaluation, phase: "finished" })
  expect(eligible()).toBe(false)
  expect(session.canSendEventNotices()).toBe(false)
  session.observe(ready)
  expect(eligible()).toBe(true)
  session.observe({ ...evaluation, phase: "started" })
  now = 30
  expect(eligible()).toBe(false)
  session.observe(heartbeat)
  expect(eligible()).toBe(false)
  expect(session.remainingMs()).toBe(28)
  session.observe({ ...evaluation, phase: "finished" })
  expect(session.remainingMs()).toBe(10)
  session.observe(ready)
  expect(eligible()).toBe(true)
  expect(session.canSendEventNotices()).toBe(true)
  session.observe({ ...evaluation, phase: "started" })
  expect(() =>
    session.observe({ ...evaluation, phase: "started" }),
  ).toThrowErrorMatchingSnapshot()
  expect(session.remainingMs()).toBe(0)
  expect(session.canSendEventNotices()).toBe(false)
})
