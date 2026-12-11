import { createClient } from "@polkadot-api/substrate-client"
import { getWsProvider } from "@polkadot-api/ws-provider"
import { RuntimeReader, readRpcHeader } from "../chain/read-runtime.ts"
import { checkSignal, hash, rpcFailure } from "../chain/rpc.ts"
import {
  ChainError,
  type Hex,
  type PinnedBlock,
  type RuntimeDescriptor,
} from "../chain/source.ts"
import { StorageReader } from "../chain/storage-source.ts"
import { type Config, monitorConfig } from "../config.ts"
import { loadInvariants } from "../invariants/definition.ts"
import { InvariantRunner } from "../invariants/runner.ts"
import { monitorLimits } from "../monitor/limits.ts"
import { reconcileSnapshot } from "../monitor/snapshot.ts"
import { StateStore } from "../monitor/state-store.ts"
import { WatchCoverage } from "../monitor/watch-coverage.ts"
import { InvariantRegistry } from "../runtime/registry.ts"

function runtimeSummary({
  blockHash,
  codeHash,
  metadataHash,
  specName,
  specVersion,
}: RuntimeDescriptor) {
  return { blockHash, codeHash, metadataHash, specName, specVersion }
}

export async function preflightRuntime(
  config: Config,
  genesis: Hex,
  blockHash: Hex,
  signal: AbortSignal,
) {
  const chain = config.chains.find((chain) => chain.genesis === genesis)
  if (!chain?.monitor)
    throw new Error("Select a configured monitored chain by genesis hash")
  const registry = new InvariantRegistry(
    await loadInvariants(monitorConfig(config, chain)),
  )
  const client = createClient(getWsProvider(chain.rpc))
  const deadline = () =>
    AbortSignal.any([signal, AbortSignal.timeout(chain.connectionTimeoutMs)])
  try {
    const identity = deadline()
    try {
      const actual = hash(
        await client.request("chainSpec_v1_genesisHash", [], identity),
      )
      if (actual !== genesis)
        throw new ChainError(
          "genesis-mismatch",
          "Unexpected chain genesis hash",
        )
    } catch (error) {
      throw rpcFailure(error, identity)
    }
    const block = await readRpcHeader(client, blockHash, deadline())
    const runtimes = new RuntimeReader(
      client,
      chain.connectionTimeoutMs,
      "value",
    )
    const reader = new StorageReader(
      client,
      monitorLimits.snapshotBatchSize,
      chain.connectionTimeoutMs,
      monitorLimits.fetchConcurrency,
    )
    const pin: PinnedBlock = {
      block,
      signal,
      runtime: () => runtimes.read(blockHash, signal),
      async executionRuntime() {
        if (block.number === 0) return null
        try {
          return await runtimes.read(block.parentHash, signal)
        } catch (error) {
          if (error instanceof ChainError && error.kind === "unavailable")
            throw new ChainError(
              "incomplete",
              "Execution runtime is unavailable at the parent block",
              { cause: error },
            )
          throw error
        }
      },
      snapshot: (watch) => reader.snapshot(blockHash, watch, signal),
    }
    const prepared = await registry.prepareAt(genesis, pin)
    const raw = new StateStore()
    const rows = await reconcileSnapshot(
      pin,
      new WatchCoverage(prepared.watch),
      raw,
    )
    const runner = new InvariantRunner(raw, registry)
    try {
      checkSignal(signal)
      const { results } = runner.settle(
        prepared,
        { blockHash, covered: prepared.watch },
        rows,
        {
          blockNumber: block.number,
          observedAt: Date.now(),
          continuous: false,
          previous: new Map(),
        },
      )
      checkSignal(signal)
      const { installed, execution } = prepared.runtime
      return {
        genesis,
        block: { hash: block.hash, number: block.number },
        installed: runtimeSummary(installed),
        execution: execution ? runtimeSummary(execution) : null,
        checks: results.map(({ checkId, revision, branch, outcome }) => ({
          checkId,
          revision,
          branch,
          outcome:
            outcome.kind === "evaluated"
              ? { ...outcome, kind: "runnable" as const }
              : outcome,
        })),
      }
    } finally {
      runner.dispose()
    }
  } finally {
    client.destroy()
  }
}
