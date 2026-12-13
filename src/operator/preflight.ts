import { constants } from "node:fs"
import { access, mkdir, mkdtemp, rmdir, stat } from "node:fs/promises"
import { join } from "node:path"
import { openHeadSource, openStateSource } from "../chain/client.ts"
import { ChainError } from "../chain/source.ts"
import {
  type Command,
  type Config,
  ConfigurationError,
  matrixStateDirectory,
  monitorConfig,
  providerCredentialKeys,
} from "../config.ts"
import { loadInvariants } from "../invariants/definition.ts"
import { InvariantRegistry } from "../runtime/registry.ts"

async function checkCommand(command: Command, field: string) {
  try {
    const [cwd, entry] = await Promise.all([
      stat(command.cwd),
      stat(command.entry),
    ])
    if (!cwd.isDirectory() || !entry.isFile())
      throw new Error("Invalid command paths")
    await access(command.cwd, constants.X_OK)
    await access(
      command.entry,
      command.runtime === "bun" ? constants.R_OK : constants.X_OK,
    )
  } catch {
    throw new ConfigurationError(
      `${field} is unavailable. Check its entry and working directory mounts.`,
    )
  }
}

async function checkWritableDirectory(path: string, field: string) {
  try {
    await mkdir(path, { recursive: true })
    const probe = await mkdtemp(join(path, ".startup-"))
    await rmdir(probe)
  } catch {
    throw new ConfigurationError(
      `${field} is not writable. Mount a volume writable by the service user.`,
    )
  }
}

export async function checkOperatorStartup(
  config: Config,
  signal: AbortSignal,
  mode: "local" | "rpc" = "rpc",
) {
  signal.throwIfAborted()
  await checkWritableDirectory(config.dataDirectory, "dataDirectory")
  for (const provider of config.chatProviders) {
    const field = `Chat provider ${provider.id}`
    if (provider.kind === "script") {
      await checkCommand(provider.command, field)
      continue
    }
    for (const key of providerCredentialKeys(provider)) {
      if (!process.env[key]?.trim())
        throw new ConfigurationError(
          `${field} requires ${key} in the service environment.`,
        )
    }
    if (provider.kind === "matrix")
      await checkWritableDirectory(
        matrixStateDirectory(config, provider),
        `${field} stateDirectory`,
      )
  }
  const probes = []
  for (const chain of config.chains) {
    signal.throwIfAborted()
    for (const check of chain.checks)
      await checkCommand(
        check.command,
        `Chain ${chain.label}, check ${check.id}`,
      )
    const invariants = chain.monitor
      ? await loadInvariants(monitorConfig(config, chain)).catch(() => {
          throw new ConfigurationError(
            `Chain ${chain.label} could not load its invariants. Check the configured module paths and IDs.`,
          )
        })
      : undefined
    if (mode === "rpc" && (invariants || chain.checks.length > 0))
      probes.push({ chain, invariants })
  }

  for (const { chain, invariants } of probes) {
    const registry = invariants && new InvariantRegistry(invariants)
    try {
      const options = {
        expectedGenesisHash: chain.genesis,
        endpoint: chain.rpc,
        requestTimeoutMs: chain.connectionTimeoutMs,
        startupTimeoutMs: chain.connectionTimeoutMs,
      }
      const source = registry
        ? await openStateSource(
            {
              ...options,
              probeWatch: async (block) =>
                (await registry.prepareAt(chain.genesis, block)).watch,
            },
            signal,
          )
        : await openHeadSource(options, signal)
      source.close()
    } catch (error) {
      signal.throwIfAborted()
      const kind = error instanceof ChainError ? error.kind : undefined
      if (kind === "genesis-mismatch")
        throw new ConfigurationError(
          `Chain ${chain.label} has the wrong RPC genesis. Use an endpoint for ${chain.genesis}.`,
        )
      if (
        kind === "unsupported" ||
        kind === "incomplete" ||
        kind === "deadline"
      )
        throw new ConfigurationError(
          registry
            ? `Chain ${chain.label} failed its RPC capability check. Verify chain-head, wildcard storage subscription, and pinned reads on the configured node.`
            : `Chain ${chain.label} failed its RPC capability check. Verify chain-head and historical header reads on the configured node.`,
        )
      throw new ConfigurationError(
        `Chain ${chain.label} could not initialize RPC. Check that its WebSocket endpoint is reachable from the service and the node is synchronized.`,
      )
    }
  }
}
