import { stdout } from "node:process"
import { setTimeout as sleep } from "node:timers/promises"
import { abortable } from "../chain/rpc.ts"
import type { MonitorConfig } from "../config.ts"
import { readCoreFrames } from "../core/protocol.ts"
import { sessionFailureReason } from "../core/session-failure.ts"
import {
  openStateRepository,
  type StateRepository,
} from "../db/state-repository.ts"
import { createLogger } from "../logger.ts"
import type { Hex } from "../types.ts"
import { MonitorOutput } from "./output.ts"

export type MonitorWork = (session: {
  config: MonitorConfig
  repo: StateRepository
  signal: AbortSignal
  output: MonitorOutput
}) => Promise<void>

function writeStdout(bytes: Uint8Array) {
  return new Promise<void>((resolve, reject) => {
    stdout.write(bytes, (error) => (error ? reject(error) : resolve()))
  })
}

/** Serve one initialized pipe. The supervisor starts a new process on session failure. */
export async function serveMonitor(
  work: MonitorWork,
  input = Bun.stdin.stream(),
  write = writeStdout,
) {
  const reader = input.getReader()
  async function* chunks() {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) return
      yield chunk.value
    }
  }
  const frames = readCoreFrames(chunks())
  const stop = new AbortController()
  const { signal } = stop
  let genesis: Hex | undefined
  let repo: StateRepository | undefined
  const tasks: Promise<void>[] = []

  async function run() {
    const { value: init } = await frames.next()
    if (init?.kind !== "init") throw new Error("Missing monitor configuration")
    const { config } = init
    genesis = init.genesis
    const state = openStateRepository(config.statePath, init.genesis)
    repo = state
    const output = new MonitorOutput(state.outbox, (bytes) => {
      signal.throwIfAborted()
      return abortable(write(bytes), signal)
    })
    async function receive() {
      for await (const frame of frames) {
        if (frame.kind === "shutdown") {
          stop.abort()
          return
        }
        if (frame.kind === "ack") state.outbox.acknowledge(frame.id)
      }
    }
    async function heartbeats() {
      const interval = Math.max(1, Math.floor(config.heartbeatTimeoutMs / 3))
      while (!signal.aborted) {
        await sleep(interval, undefined, { signal })
        await output.heartbeat()
      }
    }
    async function evaluate() {
      await work({ config, repo: state, output, signal })
      if (!signal.aborted) throw new Error("Monitor work ended unexpectedly")
    }
    const sequence = state.readCheckpoint().sequence
    tasks.push(
      receive(),
      heartbeats(),
      output.revoke(),
      output.publish(sequence, null),
      evaluate(),
    )
    await Promise.all(tasks)
  }

  async function close() {
    stop.abort()
    try {
      await reader.cancel()
    } finally {
      await Promise.allSettled(tasks)
      reader.releaseLock()
      repo?.close()
    }
  }

  try {
    await run()
      .catch((error) => {
        if (!signal.aborted) throw error
      })
      .finally(close)
  } catch (error) {
    createLogger().error(
      { genesis, role: "monitor", reason: sessionFailureReason(error) },
      "Monitor session failed",
    )
    throw error
  }
}
