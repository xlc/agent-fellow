import { Blake2256 } from "@polkadot-api/substrate-bindings"
import type { SubstrateClient } from "@polkadot-api/substrate-client"
import { z } from "zod"
import {
  bytes,
  checkSignal,
  decodeRpcHeader,
  fromHex,
  hash,
  rpcFailure,
  toHex,
} from "./rpc.ts"
import { ChainError, type Hex, type RuntimeDescriptor } from "./source.ts"

const codeKey = "0x3a636f6465"
const runtimeVersion = z.object({
  specName: z.string().min(1),
  specVersion: z.int().nonnegative(),
})

export async function readRpcHeader(
  client: SubstrateClient,
  block: Hex,
  signal: AbortSignal,
) {
  try {
    checkSignal(signal)
    const raw = await client.request<unknown>(
      "chain_getHeader",
      [block],
      signal,
    )
    checkSignal(signal)
    if (raw === null)
      throw new ChainError("unavailable", "Historical header is unavailable")
    return decodeRpcHeader(block, raw)
  } catch (error) {
    throw rpcFailure(error, signal)
  }
}

export class RuntimeReader {
  readonly #byCode = new Map<Hex, Omit<RuntimeDescriptor, "blockHash">>()

  constructor(
    private readonly client: SubstrateClient,
    private readonly requestTimeoutMs: number,
    private readonly codeRead: "hash" | "value" = "hash",
  ) {}

  async read(block: Hex, caller: AbortSignal): Promise<RuntimeDescriptor> {
    const signal = AbortSignal.any([
      caller,
      AbortSignal.timeout(this.requestTimeoutMs),
    ])
    try {
      checkSignal(signal)
      const method =
        this.codeRead === "hash" ? "state_getStorageHash" : "state_getStorage"
      const code = await this.client.request<unknown>(
        method,
        [codeKey, block],
        signal,
      )
      checkSignal(signal)
      if (code === null)
        throw new ChainError(
          "unavailable",
          "Installed runtime code is unavailable",
        )
      const codeHash =
        this.codeRead === "hash"
          ? hash(code)
          : toHex(Blake2256(fromHex(bytes(code))))
      let runtime = this.#byCode.get(codeHash)
      if (!runtime) {
        const [version, raw] = await Promise.all([
          this.client.request<unknown>(
            "state_getRuntimeVersion",
            [block],
            signal,
          ),
          this.client.request<unknown>("state_getMetadata", [block], signal),
        ])
        checkSignal(signal)
        const metadata = fromHex(bytes(raw))
        runtime = {
          codeHash,
          ...runtimeVersion.parse(version),
          metadataHash: toHex(Blake2256(metadata)),
          metadata,
        }
        if (this.#byCode.size >= 8) {
          const oldest = this.#byCode.keys().next()
          if (!oldest.done) this.#byCode.delete(oldest.value)
        }
        this.#byCode.set(codeHash, runtime)
      }
      return {
        ...runtime,
        blockHash: block,
        metadata: new Uint8Array(runtime.metadata),
      }
    } catch (error) {
      throw rpcFailure(error, signal)
    }
  }
}
