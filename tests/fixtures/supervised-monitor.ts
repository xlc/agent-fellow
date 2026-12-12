import { writeSync } from "node:fs"
import {
  encodeFrame,
  type MonitorFrame,
  readCoreFrames,
} from "../../src/core/protocol.ts"
import { monitorReplayFixture } from "./monitor-replay.ts"

const send = (frame: MonitorFrame) => writeSync(1, encodeFrame(frame))
const { result, ready, heartbeat } = monitorReplayFixture()
for await (const frame of readCoreFrames(Bun.stdin.stream())) {
  if (frame.kind === "shutdown") break
  if (frame.kind === "ack") {
    if (frame.id !== result.id) throw new Error("Unexpected ACK")
    send(ready)
    continue
  }
  const mode = frame.config.invariants[0]?.settings
  if (mode === "invalid-json") {
    writeSync(1, "{broken:private:fixture-secret}\n")
    continue
  }
  if (mode === "healthy") {
    writeSync(2, '{"level":40,"time":0,')
    writeSync(2, '"msg":"Fixture monitor diagnostic"}\n')
  }
  const phase = {
    version: frame.version,
    genesis: frame.genesis,
    kind: "evaluation",
  } as const
  send({ ...phase, phase: "started" })
  if (mode === "stalled") {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
  } else if (mode === "heartbeats") {
    setInterval(() => send(heartbeat), 10)
  } else {
    send({ ...phase, phase: "finished" })
    send(result)
  }
}
