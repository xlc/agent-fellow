import { dirname, extname, isAbsolute, join, resolve } from "node:path"
import { execPath } from "node:process"
import { pathToFileURL } from "node:url"
import { z } from "zod"
import { type Hex, hashSchema, idSchema, jsonValueSchema } from "./types.ts"

const milliseconds = z.int().min(1).max(2_147_483_647)
const positiveInt = z.int().positive()
const pathText = z
  .string()
  .min(1)
  .refine((value) => !value.includes("\0"))
const absolutePath = pathText.refine(isAbsolute)
const environmentKey = z.string().regex(/^[a-z_][a-z0-9_]*$/i)
const rpcUrl = z.url({ protocol: /^wss?$/ }).refine((url) => {
  return /^wss?:\/\//i.test(url) && !url.includes("#")
})

const retrySchema = z
  .strictObject({
    attempts: z.int().nonnegative().default(5),
    initialDelayMs: milliseconds.default(500),
    maxDelayMs: milliseconds.default(30_000),
  })
  .refine(({ initialDelayMs, maxDelayMs }) => initialDelayMs <= maxDelayMs, {
    path: ["maxDelayMs"],
  })

const commandSchema = z.strictObject({
  runtime: z.enum(["bun", "exec"]),
  entry: pathText,
  args: z.array(z.string().refine((arg) => !arg.includes("\0"))).default([]),
  cwd: pathText.default("."),
  env: z.array(environmentKey).default([]),
  timeoutMs: milliseconds.default(30_000),
  maxOutputBytes: positiveInt.default(64 * 1024),
})

const invariantSchema = z.strictObject({
  id: idSchema,
  module: pathText,
  category: z
    .enum(["general", "accounting", "migration-health"])
    .default("general"),
  settings: jsonValueSchema.optional(),
  migrationProgressMs: milliseconds.optional(),
})

const monitorLimitsSchema = z.strictObject({
  snapshotBatchSize: positiveInt.default(1024),
  maxBufferedHeads: positiveInt.default(8),
  evaluationTimeoutMs: milliseconds.default(120_000),
  fetchConcurrency: positiveInt.default(4),
  retainedSyncEvents: z.int().nonnegative().default(1000),
})

const monitorSchema = z.strictObject({
  invariants: z.array(invariantSchema).min(1),
  limits: monitorLimitsSchema.prefault({}),
  trustStorageFeed: z.boolean().default(false),
})

const governanceSchema = z.strictObject({
  track: z.int().nonnegative(),
  allowProposal: z.boolean().default(false),
  allowVote: z.boolean().default(false),
  proxyFor: z.string().trim().min(1).optional(),
  signer: z
    .strictObject({
      secretEnv: environmentKey,
    })
    .optional(),
})

const chainSchema = z.strictObject({
  genesis: hashSchema,
  label: z.string().trim().min(1),
  rpc: rpcUrl,
  connectionTimeoutMs: milliseconds.default(10_000),
  retry: retrySchema.prefault({}),
  monitor: monitorSchema.optional(),
  governance: governanceSchema.optional(),
  checks: z
    .array(
      z.strictObject({
        id: idSchema,
        intervalMs: milliseconds,
        revision: idSchema.default("1"),
        command: commandSchema,
      }),
    )
    .default([]),
})

const actionSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("notify"),
    notificationId: idSchema,
    repeat: z
      .discriminatedUnion("kind", [
        z.strictObject({ kind: z.literal("once") }),
        z.strictObject({
          kind: z.literal("interval"),
          intervalMs: positiveInt,
        }),
      ])
      .default({ kind: "once" }),
  }),
  z
    .strictObject({
      kind: z.literal("pause"),
      targetGenesis: hashSchema,
      proposal: z.strictObject({
        id: idSchema,
        settings: jsonValueSchema.optional(),
      }),
      propose: z.boolean().default(false),
      vote: z.enum(["aye", "nay"]).optional(),
    })
    .refine(({ propose, vote }) => propose || vote !== undefined, {
      path: ["propose"],
    }),
])

const configSchema = z.strictObject({
  chains: z.array(chainSchema).min(1),
  dataDirectory: pathText.default("data"),
  dryRun: z.boolean().default(true),
  freshnessMs: milliseconds.default(30_000),
  heartbeatTimeoutMs: milliseconds.default(15_000),
  notifications: z
    .array(
      z.strictObject({
        id: idSchema,
        destination: z.string().trim().min(1),
        command: commandSchema,
        credentialEnv: z.array(environmentKey).default([]),
        retry: retrySchema.prefault({}),
      }),
    )
    .default([]),
  rules: z
    .array(
      z.strictObject({
        id: idSchema,
        sourceGenesis: hashSchema,
        checkId: idSchema,
        status: z.enum(["warning", "error"]),
        actions: z.array(actionSchema).min(1),
      }),
    )
    .default([]),
})

export type ConfigInput = z.input<typeof configSchema>
export type Config = z.output<typeof configSchema>
export type Command = z.output<typeof commandSchema>
export type Notification = Config["notifications"][number]

export class ConfigurationError extends Error {}

export function defineConfig(config: ConfigInput): ConfigInput {
  return config
}

export async function loadConfig(
  path: string,
  workingDirectory = ".",
  forceDryRun = false,
): Promise<Config> {
  const file = resolve(workingDirectory, path)
  if (![".ts", ".mts"].includes(extname(file))) {
    throw new ConfigurationError(
      "Configuration must be a local TypeScript file",
    )
  }
  let value: unknown
  try {
    const module = await import(pathToFileURL(file).href)
    value = module.default
  } catch {
    throw new ConfigurationError("Could not load the configuration module")
  }
  return validateConfig(value, dirname(file), forceDryRun)
}

export function validateConfig(
  value: unknown,
  baseDirectory: string,
  forceDryRun = false,
): Config {
  const parsed = configSchema.safeParse(value)
  if (!parsed.success) {
    const path = parsed.error.issues[0]?.path ?? []
    const settingsIndex = path.indexOf("settings")
    const field = (
      settingsIndex < 0 ? path : path.slice(0, settingsIndex + 1)
    ).join(".")
    throw new ConfigurationError(`Invalid configuration at ${field || "root"}`)
  }
  const config = parsed.data
  if (forceDryRun) config.dryRun = true
  config.dataDirectory = resolve(baseDirectory, config.dataDirectory)
  const chains = new Map<
    Hex,
    {
      checks: Set<string>
      governance: Config["chains"][number]["governance"]
    }
  >()
  const coreEnv = new Set(["BUN_OPTIONS"])
  for (const chain of config.chains) {
    const signer = chain.governance?.signer
    if (signer) coreEnv.add(signer.secretEnv.toUpperCase())
  }
  const checkEnv = new Set(coreEnv)
  for (const [index, item] of config.notifications.entries()) {
    validateEnvironment(
      item.credentialEnv,
      coreEnv,
      `notifications.${index}.credentialEnv`,
    )
    for (const key of item.credentialEnv) checkEnv.add(key.toUpperCase())
  }
  for (const [index, chain] of config.chains.entries()) {
    const field = `chains.${index}`
    if (chains.has(chain.genesis)) {
      throw new ConfigurationError(`Duplicate chain at ${field}.genesis`)
    }
    const chainChecks = new Set<string>()
    chains.set(chain.genesis, {
      checks: chainChecks,
      governance: chain.governance,
    })
    for (const [i, invariant] of (chain.monitor?.invariants ?? []).entries()) {
      addId(chainChecks, invariant.id, `${field}.monitor.invariants.${i}.id`)
      invariant.module = resolve(baseDirectory, invariant.module)
    }
    for (const [i, check] of chain.checks.entries()) {
      addId(chainChecks, check.id, `${field}.checks.${i}.id`)
      validateEnvironment(
        check.command.env,
        checkEnv,
        `${field}.checks.${i}.command.env`,
      )
      resolveCommand(check.command, baseDirectory)
    }
  }
  const notifications = new Set<string>()
  for (const [index, item] of config.notifications.entries()) {
    addId(notifications, item.id, `notifications.${index}.id`)
    validateEnvironment(
      item.command.env,
      checkEnv,
      `notifications.${index}.command.env`,
    )
    resolveCommand(item.command, baseDirectory)
  }
  const rules = new Set<string>()
  const notificationIntervals = new Map<string, number | null>()
  for (const [index, rule] of config.rules.entries()) {
    const field = `rules.${index}`
    addId(rules, rule.id, `${field}.id`)
    const source = chains.get(rule.sourceGenesis)
    if (!source)
      throw new ConfigurationError(`Unknown chain at ${field}.sourceGenesis`)
    if (!source.checks.has(rule.checkId))
      throw new ConfigurationError(`Unknown check at ${field}.checkId`)
    for (const [i, action] of rule.actions.entries()) {
      const actionField = `${field}.actions.${i}`
      if (action.kind === "notify") {
        if (!notifications.has(action.notificationId)) {
          throw new ConfigurationError(
            `Unknown notification at ${actionField}.notificationId`,
          )
        }
        const scope = JSON.stringify([
          rule.sourceGenesis,
          rule.checkId,
          rule.status,
          action.notificationId,
        ])
        const interval =
          action.repeat.kind === "interval" ? action.repeat.intervalMs : null
        const previous = notificationIntervals.get(scope)
        if (previous !== undefined && previous !== interval)
          throw new ConfigurationError(
            `Conflicting notification repeat policy at ${actionField}.repeat`,
          )
        notificationIntervals.set(scope, interval)
        continue
      }
      const target = chains.get(action.targetGenesis)?.governance
      if (!target)
        throw new ConfigurationError(
          `Unknown governance target at ${actionField}.targetGenesis`,
        )
      if (config.dryRun) continue
      if (action.propose && !target.allowProposal) {
        throw new ConfigurationError(
          `Proposal permission required at ${actionField}.propose`,
        )
      }
      if (action.vote && !target.allowVote) {
        throw new ConfigurationError(
          `Vote permission required at ${actionField}.vote`,
        )
      }
      if (!target.signer)
        throw new ConfigurationError(
          `Signing configuration required at ${actionField}`,
        )
      if (!target.proxyFor)
        throw new ConfigurationError(`Proxy account required at ${actionField}`)
    }
  }
  return config
}

function addId(ids: Set<string>, id: string, field: string) {
  if (ids.has(id)) throw new ConfigurationError(`Duplicate ID at ${field}`)
  ids.add(id)
}

function validateEnvironment(
  keys: string[],
  protectedKeys: Set<string>,
  field: string,
) {
  for (const key of keys) {
    if (protectedKeys.has(key.toUpperCase())) {
      throw new ConfigurationError(`Protected environment variable at ${field}`)
    }
  }
}

function resolveCommand(command: Command, base: string) {
  command.entry = resolve(base, command.entry)
  command.cwd = resolve(base, command.cwd)
}

export function commandInvocation(
  command: Command,
  environment: NodeJS.ProcessEnv,
) {
  const env: [string, string][] = []
  for (const key of command.env) {
    const value = Object.hasOwn(environment, key) ? environment[key] : undefined
    if (value !== undefined) env.push([key, value])
  }
  const entry =
    command.runtime === "bun"
      ? [execPath, "--no-env-file", command.entry]
      : [command.entry]
  return {
    argv: [...entry, ...command.args],
    cwd: command.cwd,
    env: Object.fromEntries(env),
  }
}

export function notificationInvocation(
  item: Notification,
  environment: NodeJS.ProcessEnv,
) {
  return commandInvocation(
    { ...item.command, env: [...item.command.env, ...item.credentialEnv] },
    environment,
  )
}

export const monitorConfigSchema = z.strictObject({
  rpc: rpcUrl,
  statePath: absolutePath,
  heartbeatTimeoutMs: milliseconds,
  connectionTimeoutMs: milliseconds,
  limits: monitorLimitsSchema,
  invariants: z.array(invariantSchema.extend({ module: absolutePath })).min(1),
  trustStorageFeed: z.boolean(),
})

export type MonitorConfig = z.output<typeof monitorConfigSchema>

export function monitorConfig(
  config: Config,
  chain: Config["chains"][number],
): MonitorConfig {
  if (!chain.monitor)
    throw new ConfigurationError("Chain has no monitor configured")
  return {
    rpc: chain.rpc,
    heartbeatTimeoutMs: config.heartbeatTimeoutMs,
    statePath: join(
      config.dataDirectory,
      "chains",
      chain.genesis,
      "state.sqlite",
    ),
    connectionTimeoutMs: chain.connectionTimeoutMs,
    limits: chain.monitor.limits,
    invariants: chain.monitor.invariants,
    trustStorageFeed: chain.monitor.trustStorageFeed,
  }
}

export function monitorInvocation(entry: string) {
  const path = resolve(entry)
  return {
    argv: [execPath, "--no-env-file", path],
    cwd: dirname(path),
    env: {},
  }
}
