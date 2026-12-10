import { Blake2256 } from "@polkadot-api/substrate-bindings"
import { abortable, bytes, fromHex, toHex } from "../chain/rpc.ts"
import type { Hex } from "../chain/source.ts"
import type { Config } from "../config.ts"
import {
  cancelBeforeBroadcast,
  eligibleOperation,
  persistSignedAttempt,
  reserveGovernanceAttempt,
} from "../core/governance-attempts.ts"
import type { PauseEvidence } from "../core/pause-plans.ts"
import type { MonitorReadiness } from "../core/protocol.ts"
import type { DatabaseConnection } from "../db/connection.ts"
import {
  type Operation,
  type SubmissionEvidence,
  transactionContextSchema,
} from "./reconcile.ts"

type AuthorizedTarget = NonNullable<ReturnType<typeof eligibleOperation>>

type TransactionContext = Pick<
  SubmissionEvidence,
  "runtime" | "nonce" | "birth" | "death" | "finalizedBeforeBroadcast"
>

/** A verified target adapter builds the call from owner settings and checks funds and mortality. */
export type PreparedTransaction = {
  evidence: TransactionContext
  /** Synchronous check of the target subscription after asynchronous work. */
  current(): boolean
  sign(signal: AbortSignal): Promise<Hex>
}

export type PreparationRequest =
  | {
      operation: Extract<Operation, { kind: "submit" }>
      representation: "inline" | "lookup"
    }
  | { operation: Exclude<Operation, { kind: "submit" }> }

export type SubmissionClient = {
  genesis: Hex
  delegate: Hex
  prepare(
    request: PreparationRequest,
    target: AuthorizedTarget,
    signal: AbortSignal,
  ): Promise<PreparedTransaction>
  broadcast(encoded: Hex, signal: AbortSignal): Promise<void>
}

/** Hold the delegate lane from nonce lookup through settlement. Only this function hands bytes to RPC. */
export async function submitGovernanceStep(
  core: DatabaseConnection,
  config: Config,
  session: MonitorReadiness,
  claim: PauseEvidence,
  request: PreparationRequest,
  client: SubmissionClient,
  shutdown: AbortSignal,
  viewCurrent = () => true,
) {
  const { operation } = request
  shutdown.throwIfAborted()
  const eligible = () =>
    viewCurrent() &&
    eligibleOperation(core, config, session, claim, operation, Date.now())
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
    client.delegate,
    operation,
  )
  if (!id) return null
  let handedToRpc = false
  try {
    const tx = await abortable(client.prepare(request, target, signal), signal)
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
      delegate: client.delegate,
      extrinsicHash: toHex(Blake2256(fromHex(encoded))),
    }
    if (!persistSignedAttempt(core, config, session, id, signed)) return null
    signal.throwIfAborted()
    if (!tx.current() || !eligible()) return null
    handedToRpc = true
    await abortable(client.broadcast(encoded, signal), signal)
    return id
  } finally {
    // A disconnected or cancelled broadcast can still have reached the pool.
    if (!handedToRpc) cancelBeforeBroadcast(core, id)
  }
}
