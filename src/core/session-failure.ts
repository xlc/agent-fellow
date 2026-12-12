import { ChainError } from "../chain/source.ts"
import { ProtocolError } from "./protocol.ts"

export function sessionFailureReason(error: unknown) {
  if (error instanceof ChainError) return error.kind
  if (error instanceof ProtocolError) return error.reason
  if (error instanceof DOMException && error.name === "TimeoutError")
    return "deadline"
  return "unexpected"
}
