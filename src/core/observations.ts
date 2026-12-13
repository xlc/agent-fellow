import type { CheckOutcome, Hex } from "../types.ts"
import type { DurableFrame } from "./protocol.ts"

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

export type ObservationResult = CheckObservation | MonitorResult

export type ObservationCorrection = ObservationIdentity & {
  kind: "correction"
  orphanedResultId: string
}

export type ObservationPayload = ObservationResult | ObservationCorrection

export type ObservationInput =
  | { source: "monitor"; payload: MonitorResult | ObservationCorrection }
  | {
      source: "executable"
      payload: CheckObservation & { runtime?: never; branch?: never }
    }
  | { source: "executable"; payload: ObservationCorrection }

export function monitorObservation({
  version: _version,
  ...payload
}: DurableFrame): ObservationInput & { source: "monitor" } {
  return { source: "monitor", payload }
}
