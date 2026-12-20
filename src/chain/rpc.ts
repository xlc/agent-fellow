import {
  Blake2256,
  blockHeader,
  compactNumber,
} from "@polkadot-api/substrate-bindings"
import {
  OperationInaccessibleError,
  RpcError,
} from "@polkadot-api/substrate-client"
import { z } from "zod"
import { hashSchema } from "../types.ts"
import { ChainError, type Hex } from "./source.ts"

const bytesSchema = z.custom<Hex>(
  (value) =>
    typeof value === "string" &&
    value.slice(0, 2).toLowerCase() === "0x" &&
    value.length % 2 === 0 &&
    !/[^0-9a-f]/i.test(value.slice(2)),
)

export function bytes(value: unknown): Hex {
  const hex = bytesSchema.safeParse(value)
  if (!hex.success)
    throw new ChainError("incomplete", "Invalid RPC byte string")
  return `0x${hex.data.slice(2).toLowerCase()}`
}

export function fromHex(value: Hex): Uint8Array {
  return Buffer.from(value.slice(2), "hex")
}

export function toHex(value: Uint8Array): Hex {
  return `0x${Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("hex")}`
}

export function hash(value: unknown): Hex {
  const result = hashSchema.safeParse(value)
  if (!result.success)
    throw new ChainError("incomplete", "Invalid RPC block or state hash")
  return result.data
}

export function decodeBlockHeader(target: Hex, encoded: Uint8Array) {
  if (toHex(Blake2256(encoded)) !== target)
    throw new ChainError(
      "incomplete",
      "Pinned header did not match its block hash",
    )
  const header = blockHeader.dec(encoded)
  return {
    hash: target,
    number: header.number,
    parentHash: hash(header.parentHash),
    stateRoot: hash(header.stateRoot),
  }
}

const jsonHeader = z.object({
  parentHash: hashSchema,
  number: z.string().regex(/^0x[0-9a-f]+$/i),
  stateRoot: hashSchema,
  extrinsicsRoot: hashSchema,
  digest: z.object({ logs: z.array(bytesSchema) }),
})

/** The RPC supplies each digest item already SCALE-encoded, including its variant. */
export function decodeRpcHeader(target: Hex, raw: unknown) {
  const header = jsonHeader.parse(raw)
  const number = Number(header.number)
  if (!Number.isSafeInteger(number))
    throw new ChainError("incomplete", "Invalid historical block number")
  return decodeBlockHeader(
    target,
    Buffer.concat([
      fromHex(header.parentHash),
      compactNumber.enc(number),
      fromHex(header.stateRoot),
      fromHex(header.extrinsicsRoot),
      compactNumber.enc(header.digest.logs.length),
      ...header.digest.logs.map(fromHex),
    ]),
  )
}

export function rpcDeadline(timeoutMs: number, ...signals: AbortSignal[]) {
  return AbortSignal.any([...signals, AbortSignal.timeout(timeoutMs)])
}

export function abortError({ reason }: AbortSignal): ChainError {
  if (reason instanceof ChainError) return reason
  const timeout = reason?.name === "TimeoutError"
  return new ChainError(
    timeout ? "deadline" : "cancelled",
    timeout ? "RPC deadline elapsed" : "Read cancelled",
    { cause: reason },
  )
}

export function checkSignal(signal: AbortSignal): void {
  if (signal.aborted) throw abortError(signal)
}

export function rpcFailure(error: unknown, signal: AbortSignal): ChainError {
  if (signal.aborted) return abortError(signal)
  if (error instanceof ChainError) return error
  if (error instanceof OperationInaccessibleError) {
    return new ChainError(
      "unavailable",
      "Storage is unavailable at the requested block",
      { cause: error },
    )
  }
  if (error instanceof RpcError) {
    if (error.code === -32601) {
      return new ChainError(
        "unsupported",
        "The endpoint lacks a required RPC method",
        { cause: error },
      )
    }
    const detail =
      typeof error.data === "string"
        ? `${error.message} ${error.data}`
        : error.message
    if (
      error.code === -32801 ||
      /unknown\s*block|state (?:is |already )?discarded|pruned|missing trie node/i.test(
        detail,
      )
    ) {
      return new ChainError(
        "unavailable",
        "The node no longer serves the requested block",
        { cause: error },
      )
    }
  }
  return new ChainError("incomplete", "The RPC operation did not complete", {
    cause: error,
  })
}

export function abortable<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(abortError(signal))
    signal.addEventListener("abort", abort, { once: true })
    promise
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort))
    if (signal.aborted) abort()
  })
}
