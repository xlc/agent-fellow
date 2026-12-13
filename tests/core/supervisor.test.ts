import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  type ConfigInput,
  monitorConfig,
  validateConfig,
} from "../../src/config.ts"
import { monitorObservation } from "../../src/core/observations.ts"
import type { DurableFrame, MonitorReadiness } from "../../src/core/protocol.ts"
import { handleResult } from "../../src/core/rules.ts"
import { sessionFailureReason } from "../../src/core/session-failure.ts"
import { runMonitorSession } from "../../src/core/supervisor.ts"
import { openCoreDatabase } from "../../src/db/core-repository.ts"
import { actions, observations } from "../../src/db/core-schema.ts"
import { openStateRepository } from "../../src/db/state-repository.ts"
import {
  genesis,
  monitorReplayFixture,
  observedAt,
  otherGenesis,
} from "../fixtures/monitor-replay.ts"
import { scriptRoute } from "../fixtures/service-rpc.ts"

const entry = fileURLToPath(
  new URL("../fixtures/supervised-monitor.ts", import.meta.url),
)
function configuration(
  mode: string,
  delivery: Pick<ConfigInput, "chatProviders" | "notifications" | "rules"> = {},
) {
  const config = validateConfig(
    {
      ...delivery,
      chains: [
        {
          genesis,
          label: "chain",
          rpc: "ws://localhost",
          monitor: {
            invariants: [
              { module: entry, checks: [{ id: "issuance", settings: mode }] },
            ],
          },
        },
      ],
      heartbeatTimeoutMs: 1000,
    },
    ".",
  )
  const [chain] = config.chains
  if (!chain) throw new Error("Missing test chain")
  return { config, monitor: monitorConfig(config, chain) }
}

test("child receives init, committed receipts get ACKs, and shutdown revokes readiness", async () => {
  const { config, monitor } = configuration("healthy")
  const core = openCoreDatabase(":memory:")
  const controller = new AbortController()
  const { result } = monitorReplayFixture()
  let ready: MonitorReadiness | undefined
  const logs: string[] = []
  const eligible = () =>
    ready?.allowsAccountingViolation(result, "issuance", "2", 50, observedAt)
  try {
    await runMonitorSession(entry, genesis, monitor, controller.signal, {
      log(line) {
        logs.push(line)
      },
      record(frame) {
        handleResult(core, config, frame)
      },
      status(frame, session) {
        if (frame.kind !== "health") return
        ready = session
        expect(core.db.select().from(observations).all()[0]?.payload).toEqual(
          monitorObservation(result).payload,
        )
        expect(eligible()).toBe(true)
        controller.abort()
      },
    })
    expect(eligible()).toBe(false)
    expect(logs.map((line) => JSON.parse(line))).toEqual([
      { level: 40, time: 0, msg: "Fixture monitor diagnostic" },
    ])
  } finally {
    core.close()
  }
})

test.each(["stalled", "heartbeats"])(
  "supervisor reaps a %s child at the evaluation deadline",
  async (mode) => {
    const { monitor } = configuration(mode)
    let started = false
    let heartbeats = 0
    const session = runMonitorSession(
      entry,
      genesis,
      monitor,
      AbortSignal.timeout(2500),
      {
        record() {
          throw new Error("Unexpected receipt")
        },
        status(frame) {
          if (frame.kind === "evaluation") started = true
          if (frame.kind === "heartbeat") heartbeats++
        },
      },
      80,
    )
    await expect(session).rejects.toThrowErrorMatchingSnapshot()
    await expect(session.catch(sessionFailureReason)).resolves.toBe("deadline")
    expect(started).toBe(true)
    expect(heartbeats > 0).toBe(mode === "heartbeats")
  },
)

test("a malformed monitor frame surfaces a protocol failure reason", async () => {
  const { monitor } = configuration("invalid-json")
  const session = runMonitorSession(
    entry,
    genesis,
    monitor,
    AbortSignal.timeout(2500),
    { record() {}, status() {} },
  )
  await expect(session.catch(sessionFailureReason)).resolves.toBe(
    "invalid-json",
  )
})

test("a monitor startup failure identifies its chain before loading the database", async () => {
  const { monitor } = configuration("healthy")
  const directory = mkdtempSync(join(tmpdir(), "fellow-monitor-identity-"))
  const statePath = join(directory, "state.sqlite")
  const worker = fileURLToPath(
    new URL("../../src/monitor/main.ts", import.meta.url),
  )
  const logs: string[] = []
  try {
    openStateRepository(statePath, otherGenesis).close()
    await expect(
      runMonitorSession(
        worker,
        genesis,
        { ...monitor, statePath },
        AbortSignal.timeout(3000),
        {
          record() {},
          status() {},
          log: (line) => {
            logs.push(line)
          },
        },
      ),
    ).rejects.toMatchObject({ reason: "session-closed" })
    expect(logs.map((line) => JSON.parse(line))).toMatchObject([
      {
        genesis,
        role: "monitor",
        reason: "unexpected",
        msg: "Monitor session failed",
      },
    ])
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("a new monitor process replays a committed result after losing the ACK and consumes the replay ACK", async () => {
  const { result } = monitorReplayFixture()
  const routeId = "ops"
  const { config, monitor } = configuration("replay", {
    ...scriptRoute("notify.ts", "room", routeId),
    rules: [
      {
        id: "notify",
        sourceGenesis: genesis,
        checkId: result.checkId,
        status: "error",
        actions: [{ kind: "notify", notificationId: routeId }],
      },
    ],
  })
  const directory = mkdtempSync(join(tmpdir(), "agent-fellow-pipe-"))
  const path = join(directory, "state.sqlite")
  const corePath = join(directory, "agent.sqlite")
  let core = openCoreDatabase(corePath)
  const worker = fileURLToPath(
    new URL("../fixtures/monitor-worker.ts", import.meta.url),
  )
  const settings = { ...monitor, statePath: path, heartbeatTimeoutMs: 300 }
  const controller = new AbortController()
  const seen: DurableFrame[] = []
  try {
    await expect(
      runMonitorSession(worker, genesis, settings, AbortSignal.timeout(3000), {
        record(frame) {
          seen.push(frame)
          handleResult(core, config, frame)
          throw new Error("Lost ACK")
        },
        status() {},
      }),
    ).rejects.toThrowErrorMatchingSnapshot()
    core.close()
    core = openCoreDatabase(corePath)
    const statuses: string[] = []
    await runMonitorSession(
      worker,
      genesis,
      settings,
      AbortSignal.any([controller.signal, AbortSignal.timeout(3000)]),
      {
        record(frame) {
          seen.push(frame)
          expect(handleResult(core, config, frame)).toBe(false)
        },
        status(frame) {
          if (frame.kind === "health") statuses.push(frame.state.kind)
          if (frame.kind === "heartbeat" && seen.length === 2)
            controller.abort()
        },
      },
    )
    expect(controller.signal.aborted).toBe(true)
    expect(seen).toHaveLength(2)
    const [original, replay] = seen
    if (!original) throw new Error("Missing original receipt")
    expect(replay).toEqual(original)
    expect(statuses).toEqual(["ineligible"])
    expect(core.db.select().from(observations).all()).toHaveLength(1)
    expect(
      core.db
        .select({ evidence: actions.evidence, status: actions.status })
        .from(actions)
        .all(),
    ).toEqual([{ evidence: original.id, status: "pending" }])
    const reopened = openStateRepository(path, genesis)
    try {
      expect(reopened.outbox.pending(10)).toEqual([])
    } finally {
      reopened.close()
    }
  } finally {
    controller.abort()
    core.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
