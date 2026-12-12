import { stderr } from "node:process"
import { ChainError } from "../chain/source.ts"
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
  log?(line: string): void
}

async function relayMonitorLogs(
  stream: ReadableStream<Uint8Array>,
  receive: (line: string) => void,
) {
  const decoder = new TextDecoder()
  let pending: string | undefined = ""
  for await (const chunk of stream) {
    stderr.write(chunk)
    const parts = decoder.decode(chunk, { stream: true }).split("\n")
    for (const [index, part] of parts.entries()) {
      if (index > 0) {
        if (pending) receive(pending)
        pending = ""
      }
      if (pending !== undefined)
        pending =
          pending.length + part.length <= 16_384 ? pending + part : undefined
    }
  }
  if (pending) receive(pending + decoder.decode())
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
    stderr: handlers.log ? "pipe" : "inherit",
  })
  const logs =
    handlers.log && child.stderr instanceof ReadableStream
      ? relayMonitorLogs(child.stderr, handlers.log).catch(() => {})
      : undefined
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
    if (readiness.remainingMs() <= 0)
      throw new ChainError("deadline", "Monitor session deadline elapsed")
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
    if (expired)
      throw new ChainError("deadline", "Monitor session deadline elapsed")
    if (!signal.aborted) throw error
  } finally {
    readiness.close()
    if (!signal.aborted) child.kill("SIGKILL")
    try {
      await child.exited
      await logs
    } finally {
      clearTimeout(timer)
      signal.removeEventListener("abort", stop)
    }
  }
}
