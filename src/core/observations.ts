import type { CheckOutcome, Hex } from "../types.ts"
import type { DurableFrame, EventFrame } from "./protocol.ts"

type ObservationIdentity = {
  id: string
  genesis: Hex
  sequence: number
  block: { hash: Hex; number: number }
}

type CheckObservation = ObservationIdentity & {
  kind: "result"
  checkId: string
  revision: string
  observedAt: number
  outcome: CheckOutcome
}

type MonitorResult = CheckObservation & {
  runtime: string | null
  branch: string | null
}

type ExecutableResult = CheckObservation & { runtime?: never; branch?: never }

export type ObservationResult = MonitorResult | ExecutableResult

export type ObservationCorrection = ObservationIdentity & {
  kind: "correction"
  orphanedResultId: string
}

type WithoutVersion<T> = T extends EventFrame ? Omit<T, "version"> : never
export type ObservationEvent = WithoutVersion<EventFrame>
export type ObservationPayload =
  | ObservationResult
  | ObservationCorrection
  | ObservationEvent

export type ObservationInput =
  | {
      source: "monitor"
      payload: MonitorResult | ObservationCorrection | ObservationEvent
    }
  | { source: "executable"; payload: ExecutableResult | ObservationCorrection }

export function monitorPayload({
  version: _version,
  ...payload
}: DurableFrame) {
  return payload
}
