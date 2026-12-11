import { type MonitorConfig, monitorInvocation } from "../config.ts"
import { monitorLimits } from "../monitor/limits.ts"
import type { Hex } from "../types.ts"
import {
  type CoreFrame,
  type DurableFrame,
  encodeFrame,
  type MonitorFrame,
  MonitorReadiness,
  PROTOCOL_VERSION,
  receiveMonitor,
} from "./protocol.ts"

type SessionHandlers = {
  record(frame: DurableFrame): undefined
  status(
    frame: Exclude<MonitorFrame, DurableFrame>,
    readiness: MonitorReadiness,
  ): undefined
}

/** Own a child until it exits. The caller may then start a fresh session for this genesis. */
export async function runMonitorSession(
  entry: string,
  genesis: Hex,
  config: MonitorConfig,
  signal: AbortSignal,
  handlers: SessionHandlers,
  evaluationTimeoutMs = monitorLimits.evaluationTimeoutMs,
) {
  signal.throwIfAborted()
  const invocation = monitorInvocation(entry)
  const child = Bun.spawn(invocation.argv, {
    cwd: invocation.cwd,
    env: invocation.env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  })
  const readiness = new MonitorReadiness(
    genesis,
    config.heartbeatTimeoutMs,
    evaluationTimeoutMs,
  )
  const envelope = { version: PROTOCOL_VERSION, genesis } as const
  let timer: ReturnType<typeof setTimeout> | undefined
  let expired = false
  async function send(frame: CoreFrame) {
    child.stdin.write(encodeFrame(frame))
    await child.stdin.flush()
  }
  function arm() {
    clearTimeout(timer)
    const remaining = readiness.remainingMs()
    if (remaining > 0) {
      timer = setTimeout(arm, Math.ceil(remaining))
      return
    }
    expired = true
    readiness.close()
    child.kill("SIGKILL")
  }
  function stop() {
    readiness.close()
    clearTimeout(timer)
    timer = setTimeout(() => child.kill("SIGKILL"), 1000)
    void send({ ...envelope, kind: "shutdown" }).catch(() =>
      child.kill("SIGKILL"),
    )
  }
  function checkOpen() {
    signal.throwIfAborted()
    if (expired || readiness.remainingMs() <= 0)
      throw new Error("Monitor session deadline elapsed")
  }
  arm()
  signal.addEventListener("abort", stop, { once: true })
  try {
    await send({ ...envelope, kind: "init", config })
    await receiveMonitor(child.stdout, readiness, {
      record(frame) {
        checkOpen()
        handlers.record(frame)
      },
      ack: send,
      onStatus(frame) {
        checkOpen()
        if (frame.kind === "evaluation") arm()
        handlers.status(frame, readiness)
      },
    })
  } catch (error) {
    if (expired) throw new Error("Monitor session deadline elapsed")
    if (!signal.aborted) throw error
  } finally {
    readiness.close()
    if (!signal.aborted) child.kill("SIGKILL")
    try {
      await child.exited
    } finally {
      clearTimeout(timer)
      signal.removeEventListener("abort", stop)
    }
  }
}
