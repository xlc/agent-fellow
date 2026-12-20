import type { DurableFrame } from "./protocol.ts"

export function monitorPayload({
  version: _version,
  ...payload
}: DurableFrame) {
  return payload
}

type MonitorPayload = ReturnType<typeof monitorPayload>
type MonitorResult = Extract<MonitorPayload, { kind: "result" }>
type ExecutableResult = Omit<MonitorResult, "runtime" | "branch"> & {
  runtime?: never
  branch?: never
}

export type ObservationResult = MonitorResult | ExecutableResult
export type ObservationCorrection = Extract<
  MonitorPayload,
  { kind: "correction" }
>
export type ObservationEvent = Extract<MonitorPayload, { kind: "event" }>
export type ObservationPayload = MonitorPayload | ExecutableResult

export type ObservationInput =
  | { source: "monitor"; payload: MonitorPayload }
  | { source: "executable"; payload: ExecutableResult | ObservationCorrection }
