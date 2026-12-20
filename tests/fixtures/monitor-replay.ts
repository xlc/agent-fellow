import {
  type MonitorFrame,
  PROTOCOL_VERSION,
  type ResultFrame,
} from "../../src/core/protocol.ts"

export const genesis =
  "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
export const otherGenesis =
  "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
export const observedAt = 1500
export const issuance = "issuance"

export function monitorReplayFixture() {
  const identity = { version: PROTOCOL_VERSION, genesis } as const
  const firstBlock = {
    hash: "0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
    number: 24,
  } as const
  const result: ResultFrame = {
    ...identity,
    kind: "result",
    sequence: 2,
    block: firstBlock,
    id: "current-violation",
    checkId: issuance,
    revision: "2",
    runtime: "runtime-1",
    branch: "stable",
    observedAt,
    outcome: {
      kind: "evaluated",
      status: "error",
      message: "Issuance differs Δ",
      details: { balance: "340282366920938463463374607431768211455" },
    },
  }
  const oldResult: ResultFrame = {
    ...result,
    id: "old-violation",
    sequence: 1,
    revision: "1",
    observedAt: 1000,
  }
  const ready: MonitorFrame = {
    ...identity,
    kind: "health",
    state: {
      kind: "ready",
      sequence: result.sequence,
      block: firstBlock,
      finalized: firstBlock,
    },
  }
  const heartbeat: MonitorFrame = { ...identity, kind: "heartbeat" }
  const syncing: MonitorFrame = {
    ...identity,
    kind: "health",
    state: { kind: "ineligible" },
  }
  const replacement: ResultFrame = {
    ...result,
    id: "replacement-unsupported",
    sequence: 3,
    runtime: null,
    branch: null,
    block: { number: firstBlock.number, hash: otherGenesis },
    outcome: { kind: "unsupported", reason: "Unknown layout" },
  }
  const correction = {
    ...identity,
    kind: "correction",
    id: "correction",
    orphanedResultId: result.id,
    sequence: replacement.sequence,
    block: replacement.block,
  } as const satisfies MonitorFrame
  const replacementReady: MonitorFrame = {
    ...identity,
    kind: "health",
    state: {
      kind: "ready",
      sequence: replacement.sequence,
      block: replacement.block,
      finalized: replacement.block,
    },
  }
  return {
    oldResult,
    result,
    ready,
    heartbeat,
    syncing,
    replacement,
    correction,
    replacementReady,
  }
}
