import { dirname, extname, isAbsolute, join, resolve } from "node:path"
import { execPath } from "node:process"
import { pathToFileURL } from "node:url"
import { z } from "zod"
import { assetHubGenesis } from "./chain/polkadot-genesis.ts"
import {
  matrixBaseUrl,
  slackChannelId,
  validateChatDestination,
} from "./notifications/destinations.ts"
import {
  balancePolicy,
  decreasePolicy,
  outlierModelSettings,
  positiveBalance,
} from "./statistics/outliers.ts"
import {
  findingScope,
  type Hex,
  hashSchema,
  idSchema,
  jsonValueSchema,
} from "./types.ts"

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

const backoffSchema = z
  .strictObject({
    initialDelayMs: milliseconds.default(500),
    maxDelayMs: milliseconds.default(30_000),
  })
  .refine(({ initialDelayMs, maxDelayMs }) => initialDelayMs <= maxDelayMs, {
    path: ["maxDelayMs"],
  })

const retrySchema = backoffSchema.safeExtend({
  attempts: z.int().nonnegative().default(5),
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

const chatProviderSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    id: idSchema,
    kind: z.literal("script"),
    command: commandSchema,
    credentialEnv: z.array(environmentKey).default([]),
  }),
  z.strictObject({
    id: idSchema,
    kind: z.literal("slack"),
    botTokenEnv: environmentKey,
    commands: z
      .strictObject({
        allowUpdate: z.boolean().optional(),
        signingSecretEnv: environmentKey,
        teamId: z.string().regex(/^T[A-Z0-9]+$/),
        channelIds: z.array(z.string().regex(slackChannelId)).min(1),
        ownerUserIds: z.array(z.string().regex(/^[UW][A-Z0-9]+$/)).min(1),
      })
      .optional(),
  }),
  z.strictObject({
    id: idSchema,
    kind: z.literal("telegram"),
    botTokenEnv: environmentKey,
    commands: z
      .strictObject({
        allowUpdate: z.boolean().optional(),
        signingSecretEnv: environmentKey,
        channelIds: z
          .array(
            z
              .string()
              .refine((id) =>
                validateChatDestination("telegram", `telegram:${id}`),
              ),
          )
          .min(1),
        ownerUserIds: z.array(z.string().regex(/^[1-9]\d*$/)).min(1),
      })
      .optional(),
  }),
  z.strictObject({
    id: idSchema,
    kind: z.literal("matrix"),
    accessTokenEnv: environmentKey,
    baseUrl: z.string(),
    stateDirectory: pathText.optional(),
    commands: z
      .strictObject({
        allowUpdate: z.boolean().optional(),
        channelIds: z
          .array(
            z
              .string()
              .refine((id) =>
                validateChatDestination("matrix", `matrix:${id}`),
              ),
          )
          .min(1),
        ownerUserIds: z.array(z.string().regex(/^@[^\s:]+:[^\s]+$/)).min(1),
      })
      .optional(),
  }),
])

const invariantOptionsSchema = z.strictObject({
  id: idSchema,
  category: z
    .enum(["general", "accounting", "migration-health"])
    .default("general"),
  settings: jsonValueSchema.optional(),
  migrationProgressMs: milliseconds.optional(),
})
const invariantSchema = invariantOptionsSchema.extend({ module: pathText })
const invariantGroupSchema = z.strictObject({
  module: pathText,
  checks: z.array(invariantOptionsSchema).min(1),
})

const minimumDot = z
  .string()
  .regex(/^[0-9]{1,29}(?:\.[0-9]{1,10})?$/)
  .transform((value) => {
    const point = value.indexOf(".")
    const whole = point === -1 ? value : value.slice(0, point)
    const fraction = point === -1 ? "" : value.slice(point + 1)
    return BigInt(whole + fraction.padEnd(10, "0")).toString()
  })
  .pipe(positiveBalance)

const monitorSchema = z.strictObject({
  balanceOutliers: z
    .union([
      decreasePolicy.extend({ notificationId: idSchema.optional() }),
      outlierModelSettings.safeExtend({ notificationId: idSchema.optional() }),
    ])
    .transform(({ notificationId, ...model }) => ({ model, notificationId }))
    .optional(),
  largeTransfers: z
    .strictObject({ minimumDot, notificationId: idSchema.optional() })
    .transform(({ minimumDot, notificationId }) => ({
      minimumPlancks: minimumDot,
      notificationId,
    }))
    .optional(),
  invariants: z
    .array(invariantGroupSchema)
    .default([])
    .transform((groups) =>
      groups.flatMap(({ module, checks }) =>
        checks.map((check) => ({ ...check, module })),
      ),
    ),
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
  retry: backoffSchema.prefault({}),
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
  sharedInvariants: z
    .array(invariantGroupSchema.extend({ chains: z.array(hashSchema).min(1) }))
    .default([]),
  dataDirectory: pathText.default("data"),
  dryRun: z.boolean().default(true),
  freshnessMs: milliseconds.default(30_000),
  heartbeatTimeoutMs: milliseconds.default(15_000),
  chatProviders: z.array(chatProviderSchema).default([]),
  chatWebhook: z
    .strictObject({
      hostname: z.string().min(1).default("127.0.0.1"),
      port: z.int().min(1).max(65535),
    })
    .optional(),
  knownIssues: z
    .array(
      z.strictObject({
        id: idSchema,
        genesis: hashSchema,
        checkId: idSchema,
        revision: idSchema,
        status: z.enum(["warning", "error"]),
        fingerprint: hashSchema.optional(),
      }),
    )
    .default([]),
  notifications: z
    .array(
      z.strictObject({
        id: idSchema,
        destination: z
          .string()
          .trim()
          .min(1)
          .refine((value) => value.isWellFormed() && !value.includes("\0")),
        providerId: idSchema,
        retry: retrySchema.prefault({}),
      }),
    )
    .default([]),
  logForwarding: z
    .array(
      z.strictObject({
        notificationId: idSchema,
        minLevel: z.enum(["debug", "info", "warn", "error", "fatal"]),
        sources: z.array(z.enum(["core", "monitor"])).min(1),
        chainGenesis: hashSchema.optional(),
        batchIntervalMs: milliseconds,
        maxMessagesPerMinute: z.int().min(1).max(60),
        maxBufferedRecords: z.int().min(1).max(1000),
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
export type InvariantGroupInput = z.input<typeof invariantGroupSchema>
type ParsedConfig = z.output<typeof configSchema>
export type Config = Omit<ParsedConfig, "sharedInvariants">
export type ChainConfig = Config["chains"][number]
export type Command = z.output<typeof commandSchema>
export type Notification = Config["notifications"][number]
export type ChatProvider = Config["chatProviders"][number]
export type ScriptProvider = Extract<ChatProvider, { kind: "script" }>
export type SlackProvider = Extract<ChatProvider, { kind: "slack" }>
export type TelegramProvider = Extract<ChatProvider, { kind: "telegram" }>
export type MatrixProvider = Extract<ChatProvider, { kind: "matrix" }>
export type KnownIssue = Config["knownIssues"][number]

export class ConfigurationError extends Error {}

export function* matchingActions(
  config: Config,
  { genesis, checkId }: { genesis: Hex; checkId: string },
  status: "warning" | "error",
) {
  for (const rule of config.rules) {
    if (
      rule.sourceGenesis !== genesis ||
      rule.checkId !== checkId ||
      rule.status !== status
    )
      continue
    for (const action of rule.actions) yield { ruleId: rule.id, action }
  }
}

export function isAccountingInvariant(
  monitor: ChainConfig["monitor"],
  checkId: string,
) {
  return (
    monitor?.invariants.some(
      (check) => check.id === checkId && check.category === "accounting",
    ) ?? false
  )
}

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
  } catch (error) {
    if (error instanceof ConfigurationError) throw error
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
  const { sharedInvariants, ...config } = parsed.data
  if (forceDryRun) config.dryRun = true
  config.dataDirectory = resolve(baseDirectory, config.dataDirectory)
  const { providers, protectedEnv } = resolveProviders(config, baseDirectory)
  const chains = resolveChains(
    config.chains,
    sharedInvariants,
    baseDirectory,
    protectedEnv,
  )
  validateKnownIssues(config.knownIssues, chains)
  const notifications = validateNotifications(config, providers, chains)
  validateRules(config, chains, notifications)
  return config
}

function resolveProviders(config: Config, baseDirectory: string) {
  const coreEnv = new Set(["BUN_OPTIONS"])
  for (const chain of config.chains) {
    const signer = chain.governance?.signer
    if (signer) coreEnv.add(signer.secretEnv.toUpperCase())
  }
  const protectedEnv = new Set(coreEnv)
  const providers = new Map<string, ChatProvider>()
  for (const [index, provider] of config.chatProviders.entries()) {
    const field = `chatProviders.${index}`
    if (providers.has(provider.id))
      throw new ConfigurationError(`Duplicate ID at ${field}.id`)
    providers.set(provider.id, provider)
    const keys = providerCredentialKeys(provider)
    validateEnvironment(keys, coreEnv, field)
    for (const key of keys) protectedEnv.add(key.toUpperCase())
    if (
      (provider.kind === "slack" || provider.kind === "telegram") &&
      provider.commands
    ) {
      if (!config.chatWebhook)
        throw new ConfigurationError(
          `Chat webhook required at ${field}.commands`,
        )
      if (provider.id === "." || provider.id === "..")
        throw new ConfigurationError(
          `Invalid webhook provider ID at ${field}.id`,
        )
    }
    if (provider.kind === "matrix") {
      const baseUrl = matrixBaseUrl(provider.baseUrl)
      if (!baseUrl)
        throw new ConfigurationError(
          `Invalid configuration at ${field}.baseUrl`,
        )
      provider.baseUrl = baseUrl
      if (provider.stateDirectory !== undefined)
        provider.stateDirectory = resolve(
          baseDirectory,
          provider.stateDirectory,
        )
    }
  }
  // Script environments must also exclude credentials of providers declared later.
  for (const [index, provider] of config.chatProviders.entries()) {
    if (provider.kind === "script")
      resolveCommand(
        provider.command,
        baseDirectory,
        protectedEnv,
        `chatProviders.${index}`,
      )
  }
  return { providers, protectedEnv }
}

type ChainIndex = Map<Hex, { chain: ChainConfig; checkIds: Set<string> }>

function resolveChains(
  configured: ChainConfig[],
  sharedInvariants: ParsedConfig["sharedInvariants"],
  baseDirectory: string,
  protectedEnv: Set<string>,
) {
  const chains: ChainIndex = new Map()
  for (const [index, chain] of configured.entries()) {
    const field = `chains.${index}`
    if (chains.has(chain.genesis)) {
      throw new ConfigurationError(`Duplicate chain at ${field}.genesis`)
    }
    const checkIds = new Set<string>()
    chains.set(chain.genesis, { chain, checkIds })
    for (const invariant of chain.monitor?.invariants ?? []) {
      addId(checkIds, invariant.id, `${field}.monitor.invariants`)
      invariant.module = resolve(baseDirectory, invariant.module)
    }
    for (const [i, check] of chain.checks.entries()) {
      const path = `${field}.checks.${i}`
      addId(checkIds, check.id, `${path}.id`)
      resolveCommand(check.command, baseDirectory, protectedEnv, path)
    }
  }
  for (const [
    index,
    { chains: targets, module, checks },
  ] of sharedInvariants.entries()) {
    const path = resolve(baseDirectory, module)
    for (const [targetIndex, genesis] of targets.entries()) {
      const field = `sharedInvariants.${index}.chains.${targetIndex}`
      const target = chains.get(genesis)
      if (!target?.chain.monitor)
        throw new ConfigurationError(`Unknown monitored chain at ${field}`)
      for (const check of checks) {
        addId(target.checkIds, check.id, field)
        target.chain.monitor.invariants.push({ ...check, module: path })
      }
    }
  }
  for (const [index, { monitor }] of configured.entries()) {
    if (monitor?.invariants.length === 0 && !monitor.balanceOutliers)
      throw new ConfigurationError(
        `Missing invariants at chains.${index}.monitor`,
      )
  }
  return chains
}

function validateKnownIssues(issues: KnownIssue[], chains: ChainIndex) {
  const issueIds = new Set<string>()
  const issueScopes = new Set<string>()
  for (const [index, issue] of issues.entries()) {
    const field = `knownIssues.${index}`
    addId(issueIds, issue.id, `${field}.id`)
    if (!chains.get(issue.genesis)?.checkIds.has(issue.checkId))
      throw new ConfigurationError(`Unknown check at ${field}.checkId`)
    addId(issueScopes, findingScope(issue), field)
  }
}

function requireNotification(ids: Set<string>, id: string, field: string) {
  if (!ids.has(id))
    throw new ConfigurationError(
      `Unknown notification at ${field}.notificationId`,
    )
}

function validateNotifications(
  config: Config,
  providers: Map<string, ChatProvider>,
  chains: ChainIndex,
) {
  const notifications = new Set<string>()
  for (const [index, item] of config.notifications.entries()) {
    const field = `notifications.${index}`
    addId(notifications, item.id, `${field}.id`)
    const provider = providers.get(item.providerId)
    if (!provider)
      throw new ConfigurationError(`Unknown provider at ${field}.providerId`)
    if (!validateChatDestination(provider.kind, item.destination))
      throw new ConfigurationError(
        `Invalid destination at ${field}.destination`,
      )
  }
  for (const [index, chain] of config.chains.entries()) {
    for (const name of ["largeTransfers", "balanceOutliers"] as const) {
      const detector = chain.monitor?.[name]
      if (!detector) continue
      const field = `chains.${index}.monitor.${name}`
      if (name === "largeTransfers" && chain.genesis !== assetHubGenesis)
        throw new ConfigurationError(`Asset Hub is required at ${field}`)
      if (detector.notificationId)
        requireNotification(notifications, detector.notificationId, field)
    }
  }
  for (const [index, forwarding] of config.logForwarding.entries()) {
    const field = `logForwarding.${index}`
    requireNotification(notifications, forwarding.notificationId, field)
    if (forwarding.chainGenesis && !chains.has(forwarding.chainGenesis))
      throw new ConfigurationError(`Unknown chain at ${field}.chainGenesis`)
  }
  return notifications
}

function validateRules(
  config: Config,
  chains: ChainIndex,
  notifications: Set<string>,
) {
  const rules = new Set<string>()
  const notificationIntervals = new Map<string, number | null>()
  for (const [index, rule] of config.rules.entries()) {
    const field = `rules.${index}`
    addId(rules, rule.id, `${field}.id`)
    const source = chains.get(rule.sourceGenesis)
    if (!source)
      throw new ConfigurationError(`Unknown chain at ${field}.sourceGenesis`)
    if (!source.checkIds.has(rule.checkId))
      throw new ConfigurationError(`Unknown check at ${field}.checkId`)
    for (const [i, action] of rule.actions.entries()) {
      const actionField = `${field}.actions.${i}`
      if (action.kind === "notify") {
        requireNotification(notifications, action.notificationId, actionField)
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
      if (!isAccountingInvariant(source.chain.monitor, rule.checkId))
        throw new ConfigurationError(
          `Pause requires an accounting monitor invariant at ${actionField}`,
        )
      validatePauseTarget(
        action,
        chains.get(action.targetGenesis)?.chain.governance,
        config.dryRun,
        actionField,
      )
    }
  }
}

function validatePauseTarget(
  action: Extract<z.output<typeof actionSchema>, { kind: "pause" }>,
  target: ChainConfig["governance"],
  dryRun: boolean,
  field: string,
) {
  if (!target)
    throw new ConfigurationError(
      `Unknown governance target at ${field}.targetGenesis`,
    )
  if (dryRun) return
  if (action.propose && !target.allowProposal) {
    throw new ConfigurationError(
      `Proposal permission required at ${field}.propose`,
    )
  }
  if (action.vote && !target.allowVote) {
    throw new ConfigurationError(`Vote permission required at ${field}.vote`)
  }
  if (!target.signer)
    throw new ConfigurationError(`Signing configuration required at ${field}`)
  if (!target.proxyFor)
    throw new ConfigurationError(`Proxy account required at ${field}`)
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

function resolveCommand(
  command: Command,
  base: string,
  protectedEnv: Set<string>,
  field: string,
) {
  validateEnvironment(command.env, protectedEnv, `${field}.command.env`)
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

export function providerCredentialKeys(provider: ChatProvider): string[] {
  switch (provider.kind) {
    case "script":
      return provider.credentialEnv
    case "matrix":
      return [provider.accessTokenEnv]
    case "telegram":
    case "slack":
      return provider.commands
        ? [provider.botTokenEnv, provider.commands.signingSecretEnv]
        : [provider.botTokenEnv]
  }
}

export function matrixStateDirectory(config: Config, provider: MatrixProvider) {
  return provider.stateDirectory ?? join(config.dataDirectory, "matrix")
}

export function notificationInvocation(
  item: ScriptProvider,
  environment: NodeJS.ProcessEnv,
) {
  return commandInvocation(
    { ...item.command, env: [...item.command.env, ...item.credentialEnv] },
    environment,
  )
}

export const monitorConfigSchema = z
  .strictObject({
    rpc: rpcUrl,
    statePath: absolutePath,
    heartbeatTimeoutMs: milliseconds,
    connectionTimeoutMs: milliseconds,
    invariants: z.array(invariantSchema.extend({ module: absolutePath })),
    largeTransferMinimum: positiveBalance.optional(),
    balanceOutliers: balancePolicy.optional(),
  })
  .refine(
    ({ invariants, balanceOutliers }) =>
      invariants.length > 0 || balanceOutliers !== undefined,
  )

export type MonitorConfig = z.output<typeof monitorConfigSchema>

export function chainSourceOptions(
  genesis: Hex,
  {
    rpc,
    connectionTimeoutMs,
  }: Pick<ChainConfig, "rpc" | "connectionTimeoutMs">,
) {
  return {
    expectedGenesisHash: genesis,
    endpoint: rpc,
    requestTimeoutMs: connectionTimeoutMs,
    startupTimeoutMs: connectionTimeoutMs,
  }
}

export function monitorConfig(
  config: Config,
  chain: ChainConfig,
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
    invariants: chain.monitor.invariants,
    ...(chain.monitor.balanceOutliers && {
      balanceOutliers: chain.monitor.balanceOutliers.model,
    }),
    ...(chain.monitor.largeTransfers && {
      largeTransferMinimum: chain.monitor.largeTransfers.minimumPlancks,
    }),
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
