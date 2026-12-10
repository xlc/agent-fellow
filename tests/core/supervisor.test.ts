import { expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import { monitorConfig, validateConfig } from "../../src/config.ts"
import type { MonitorReadiness } from "../../src/core/protocol.ts"
import { handleResult } from "../../src/core/rules.ts"
import { runMonitorSession } from "../../src/core/supervisor.ts"
import { openCoreDatabase } from "../../src/db/core-repository.ts"
import { observations } from "../../src/db/core-schema.ts"
import {
  genesis,
  monitorReplayFixture,
  observedAt,
} from "../fixtures/monitor-replay.ts"

const entry = fileURLToPath(
  new URL("../fixtures/supervised-monitor.ts", import.meta.url),
)
function configuration(mode: string) {
  const config = validateConfig(
    {
      chains: [
        {
          genesis,
          label: "chain",
          rpc: "ws://localhost",
          monitor: {
            invariants: [{ id: "issuance", module: entry, settings: mode }],
            limits: { evaluationTimeoutMs: 80 },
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
  const eligible = () =>
    ready?.allowsAccountingViolation(result, "issuance", "2", 50, observedAt)
  try {
    await runMonitorSession(entry, genesis, monitor, controller.signal, {
      record(frame) {
        handleResult(core, config, frame)
      },
      status(frame, session) {
        if (frame.kind !== "health") return
        ready = session
        expect(core.db.select().from(observations).all()[0]?.payload).toEqual(
          result,
        )
        expect(eligible()).toBe(true)
        controller.abort()
      },
    })
    expect(eligible()).toBe(false)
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
    await expect(
      runMonitorSession(entry, genesis, monitor, AbortSignal.timeout(2500), {
        record() {
          throw new Error("Unexpected receipt")
        },
        status(frame) {
          if (frame.kind === "evaluation") started = true
          if (frame.kind === "heartbeat") heartbeats++
        },
      }),
    ).rejects.toThrow("deadline elapsed")
    expect(started).toBe(true)
    expect(heartbeats > 0).toBe(mode === "heartbeats")
  },
)
