import { ChainError } from "../chain/source.ts"
import { ProtocolError } from "./protocol.ts"

export class MonitorDeadlineError extends Error {
  constructor() {
    super("Monitor session deadline elapsed")
    this.name = "MonitorDeadlineError"
  }
}

export function sessionFailureReason(error: unknown) {
  if (error instanceof MonitorDeadlineError) return "deadline"
  // RPC deadlines can be wrapped as incomplete reads by the chain client.
  const cause =
    error instanceof ChainError && error.kind === "incomplete"
      ? error.cause
      : error
  if (cause instanceof DOMException && cause.name === "TimeoutError")
    return "deadline"
  if (error instanceof ChainError) return error.kind
  if (error instanceof ProtocolError) return error.reason
  return "unexpected"
}
