import {
  Blake2256,
  compactNumber,
  extrinsicFormat,
} from "@polkadot-api/substrate-bindings"
import { abortable, bytes, fromHex, toHex } from "../chain/rpc.ts"
import type { Hex } from "../chain/source.ts"
import type { Config } from "../config.ts"
import {
  cancelBeforeBroadcast,
  persistSignedAttempt,
  reserveGovernanceAttempt,
} from "../core/governance-attempts.ts"
import { eligibleOperation, type PauseEvidence } from "../core/pause-plans.ts"
import type { MonitorReadiness } from "../core/protocol.ts"
import type { DatabaseConnection } from "../db/connection.ts"
import type { PreparationRequest } from "./proposals.ts"
import {
  type SubmissionEvidence,
  transactionContextSchema,
} from "./reconcile.ts"

type AuthorizedTarget = NonNullable<
  ReturnType<typeof eligibleOperation>
>["target"]

export type PreparedCall = {
  callData: Hex
  extrinsicVersion: 4 | 5
}

export function encodeUnsignedExtrinsic(call: PreparedCall): Hex {
  const data = fromHex(bytes(call.callData))
  if (data.length < 2) throw new Error("Missing runtime call indices")
  const format = extrinsicFormat.enc({
    type: "bare",
    version: call.extrinsicVersion,
  })
  return toHex(
    Buffer.concat([
      compactNumber.enc(format.length + data.length),
      format,
      data,
    ]),
  )
}

type TransactionContext = Pick<
  SubmissionEvidence,
  "runtime" | "nonce" | "birth" | "death" | "finalizedBeforeBroadcast"
>

/** A verified target adapter checks funds and mortality before preparing the signature. */
export type PreparedTransaction = {
  evidence: TransactionContext
  /** Synchronous check of the target subscription after asynchronous work. */
  current(): boolean
  sign(signal: AbortSignal): Promise<Hex>
}

export type SubmissionClient = {
  genesis: Hex
  /** Encode the complete outer call against a verified runtime, using public inputs only. */
  prepareCall(
    request: PreparationRequest,
    target: AuthorizedTarget,
    blockHash: Hex,
    signal: AbortSignal,
  ): Promise<PreparedCall>
  signing?: {
    delegate: Hex
    prepare(
      call: PreparedCall,
      signal: AbortSignal,
    ): Promise<PreparedTransaction>
    broadcast(encoded: Hex, signal: AbortSignal): Promise<void>
  }
}

/** Hold the delegate lane from nonce lookup through settlement. Only this function hands bytes to RPC. */
export async function submitGovernanceStep(
  core: DatabaseConnection,
  config: Config,
  session: MonitorReadiness,
  claim: PauseEvidence,
  request: PreparationRequest,
  client: SubmissionClient,
  view: { blockHash: Hex; current(): boolean },
  shutdown: AbortSignal,
) {
  if (config.dryRun) return null
  const signing = client.signing
  if (!signing) return null
  const { operation } = request
  shutdown.throwIfAborted()
  const eligible = () =>
    !config.dryRun &&
    view.current() &&
    eligibleOperation(core, config, session, claim, operation)?.target
  const target = eligible()
  if (!target || target.genesis !== client.genesis) return null
  const chain = config.chains.find((chain) => chain.genesis === client.genesis)
  if (!chain) return null
  const signal = AbortSignal.any([
    shutdown,
    AbortSignal.timeout(chain.connectionTimeoutMs),
  ])
  const id = reserveGovernanceAttempt(
    core,
    config,
    session,
    claim,
    signing.delegate,
    operation,
  )
  if (!id) return null
  let handedToRpc = false
  try {
    const call = await abortable(
      client.prepareCall(request, target, view.blockHash, signal),
      signal,
    )
    signal.throwIfAborted()
    if (!eligible()) return null
    const tx = await abortable(signing.prepare(call, signal), signal)
    signal.throwIfAborted()
    if (!tx.current() || !eligible()) return null
    const context = transactionContextSchema.parse(tx.evidence)
    const encoded = bytes(await abortable(tx.sign(signal), signal))
    signal.throwIfAborted()
    if (encoded === "0x") throw new Error("Empty signed extrinsic")
    const signed: SubmissionEvidence = {
      ...context,
      genesis: target.genesis,
      proxyFor: target.proxyFor,
      operation,
      delegate: signing.delegate,
      extrinsicHash: toHex(Blake2256(fromHex(encoded))),
    }
    if (!persistSignedAttempt(core, config, session, id, signed)) return null
    signal.throwIfAborted()
    if (!tx.current() || !eligible()) return null
    handedToRpc = true
    await abortable(signing.broadcast(encoded, signal), signal)
    return id
  } finally {
    // A disconnected or cancelled broadcast can still have reached the pool.
    if (!handedToRpc) cancelBeforeBroadcast(core, id)
  }
}
