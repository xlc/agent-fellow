import { expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { checksByGenesis } from "../checks/index.ts"
import { assetHubGenesis } from "../src/chain/polkadot-genesis.ts"
import {
  type ConfigInput,
  loadConfig,
  monitorConfig,
  monitorInvocation,
  notificationInvocation,
  validateConfig,
} from "../src/config.ts"
import {
  invariantId,
  loadInvariantGroup,
  loadInvariants,
} from "../src/invariants/definition.ts"
import type { BalancePolicy } from "../src/statistics/outliers.ts"

import {
  genesis as source,
  otherGenesis as target,
} from "./fixtures/monitor-replay.ts"

function settings(): ConfigInput {
  return {
    chains: [
      {
        genesis: source,
        label: "Source",
        rpc: "ws://localhost:9944",
        monitor: {
          invariants: [
            {
              module: "checks/issuance.ts",
              checks: [{ id: "issuance", category: "accounting" }],
            },
          ],
        },
      },
      {
        genesis: target,
        label: "Target",
        rpc: "wss://example.invalid",
        governance: { track: 0 },
      },
    ],
    rules: [
      {
        id: "issuance",
        sourceGenesis: source,
        checkId: "issuance",
        status: "error",
        actions: [
          {
            kind: "pause",
            targetGenesis: target,
            proposal: { id: "demo" },
            propose: true,
            vote: "aye",
          },
        ],
      },
    ],
  }
}

test("large transfer settings use exact plancks and keep delivery routes in the core", () => {
  const input = (
    genesis: string,
    minimumDot: string,
    notificationId?: string,
  ) => ({
    chains: [
      {
        genesis,
        label: "Asset Hub",
        rpc: "ws://localhost:9944",
        monitor: {
          invariants: [
            { module: "checks/issuance.ts", checks: [{ id: "issuance" }] },
          ],
          largeTransfers: { minimumDot, notificationId },
        },
      },
    ],
    chatProviders: [{ id: "chat", kind: "slack", botTokenEnv: "CHAT_TOKEN" }],
    notifications: [
      { id: "review", providerId: "chat", destination: "slack:C0123456789" },
    ],
  })
  const routed = validateConfig(
    input(assetHubGenesis, "1000000.0000000001", "review"),
    import.meta.dir,
  )
  const shadow = validateConfig(
    input(assetHubGenesis, "0.0000000001"),
    import.meta.dir,
  )
  expect(
    [routed, shadow].map((config) => {
      const chain = config.chains[0]
      if (!chain) throw new Error("Missing Asset Hub fixture")
      return [
        chain.monitor?.largeTransfers,
        monitorConfig(config, chain).largeTransferMinimum,
      ]
    }),
  ).toMatchInlineSnapshot(`
    [
      [
        {
          "minimumPlancks": "10000000000000001",
          "notificationId": "review",
        },
        "10000000000000001",
      ],
      [
        {
          "minimumPlancks": "1",
          "notificationId": undefined,
        },
        "1",
      ],
    ]
  `)
  for (const invalid of [
    "0",
    "0.00000000001",
    "-1",
    "1e5",
    "34028236692093846346337460743.1768211456",
  ])
    expect(() =>
      validateConfig(input(assetHubGenesis, invalid), import.meta.dir),
    ).toThrow()
  expect(() => validateConfig(input(source, "1"), import.meta.dir)).toThrow()
  expect(() =>
    validateConfig(input(assetHubGenesis, "1", "missing"), import.meta.dir),
  ).toThrow()
})

test("Matrix homeserver URLs use a canonical device identity", () => {
  const config = validateConfig(
    {
      ...settings(),
      chatProviders: [
        {
          id: "matrix",
          kind: "matrix",
          baseUrl: "https://MATRIX.example.test:443/proxy///",
          accessTokenEnv: "MATRIX_ACCESS_TOKEN",
        },
      ],
    },
    import.meta.dir,
  )
  expect(config.chatProviders[0]).toMatchObject({
    baseUrl: "https://matrix.example.test/proxy",
  })
})

test("the dry-run example validates and keeps signer settings out of monitor configuration", async () => {
  const config = await loadConfig(
    join(import.meta.dir, "..", "config.example.ts"),
  )
  expect(config.dryRun).toBe(true)
  const chain = config.chains[0]
  if (!chain) throw new Error("Missing example monitor")
  const projection = monitorConfig(config, chain)
  expect(projection.statePath).toBe(
    join(config.dataDirectory, "chains", chain.genesis, "state.sqlite"),
  )
  expect(checksByGenesis.size).toBe(config.chains.length)
  const project = join(import.meta.dir, "..")
  expect(
    await Promise.all(
      config.chains.map(async (chain) => {
        const available = checksByGenesis.get(chain.genesis)
        if (!available) throw new Error(`Missing checks for ${chain.label}`)
        const loaded = await loadInvariants(monitorConfig(config, chain))
        return {
          chain: chain.label,
          available: Object.keys(available).map(invariantId).sort(),
          invariants: loaded.map(({ reference: { module, ...check } }) => ({
            ...check,
            module: relative(project, module),
          })),
        }
      }),
    ),
  ).toMatchSnapshot("invariants by chain")
  expect(Object.keys(projection).sort()).toEqual([
    "connectionTimeoutMs",
    "heartbeatTimeoutMs",
    "invariants",
    "rpc",
    "statePath",
  ])
})

test("invariant exports that resolve to the same check ID are rejected", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-fellow-checks-"))
  try {
    const path = join(directory, "checks.ts")
    await writeFile(
      path,
      `const check = {
        revision: "1",
        level: "error",
        declare: () => ({ kind: "unsupported", reason: "Fixture" }),
      }
      export default { totalIssuance: check, "total-issuance": check }`,
    )
    await expect(
      loadInvariantGroup(path),
    ).rejects.toThrowErrorMatchingSnapshot()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("shared invariants resolve into each selected monitor and its rules", () => {
  const config = settings()
  const [first, second] = config.chains
  if (!first || !second) throw new Error("Missing fixture chains")
  second.monitor = {}
  const entry = {
    module: "checks/health.ts",
    checks: [{ id: "shared-health", category: "accounting" as const }],
    chains: [source, `0x${"B".repeat(64)}`] as const,
  }
  config.sharedInvariants = [{ ...entry, chains: [...entry.chains] }]
  const [rule] = config.rules ?? []
  if (!rule) throw new Error("Missing fixture rule")
  config.rules?.push({
    ...rule,
    id: "shared",
    sourceGenesis: target,
    checkId: "shared-health",
  })

  const validated = validateConfig(config, "/fixture")
  expect(
    validated.chains.map((chain) =>
      monitorConfig(validated, chain).invariants.map((item) => item.id),
    ),
  ).toEqual([["issuance", "shared-health"], ["shared-health"]])
  expect(validated.chains[1]?.monitor?.invariants[0]).toEqual({
    id: "shared-health",
    module: "/fixture/checks/health.ts",
    category: "accounting",
  })

  config.sharedInvariants = [
    { ...entry, checks: [{ id: "issuance" }], chains: [source] },
  ]
  expect(() =>
    validateConfig(config, "/fixture"),
  ).toThrowErrorMatchingSnapshot()
  config.sharedInvariants = [{ ...entry, chains: [source, source] }]
  expect(() =>
    validateConfig(config, "/fixture"),
  ).toThrowErrorMatchingSnapshot()
  config.sharedInvariants = [{ ...entry, chains: [target] }]
  second.monitor = undefined
  expect(() =>
    validateConfig(config, "/fixture"),
  ).toThrowErrorMatchingSnapshot()
})

test("duplicate genesis hashes are rejected after normalization", () => {
  const config = settings()
  config.chains.push({
    genesis: `0x${source.slice(2).toUpperCase()}`,
    label: "Duplicate",
    rpc: "ws://localhost:9944",
  })
  expect(() =>
    validateConfig(config, "/fixture"),
  ).toThrowErrorMatchingSnapshot()
})

test("one notification route can use distinct policies for warnings and errors", () => {
  const config = settings()
  const [rule] = config.rules ?? []
  if (!rule) throw new Error("Missing rule")
  config.chatProviders = [
    {
      id: "ops",
      kind: "script",
      command: { runtime: "bun", entry: "notify.ts" },
    },
  ]
  config.notifications = [
    { id: "ops", providerId: "ops", destination: "local" },
  ]
  config.rules = [
    {
      ...rule,
      actions: [{ kind: "notify", notificationId: "ops" }],
    },
    {
      ...rule,
      id: "remind",
      actions: [
        {
          kind: "notify",
          notificationId: "ops",
          repeat: { kind: "interval", intervalMs: 1000 },
        },
      ],
    },
  ]
  expect(() =>
    validateConfig(config, "/fixture"),
  ).toThrowErrorMatchingSnapshot()
  const intervalRule = config.rules[1]
  if (!intervalRule) throw new Error("Missing interval rule")
  intervalRule.status = "warning"
  expect(validateConfig(config, "/fixture").rules).toMatchObject([
    { status: "error", actions: [{ repeat: { kind: "once" } }] },
    {
      status: "warning",
      actions: [{ repeat: { kind: "interval", intervalMs: 1000 } }],
    },
  ])
})

test("a non-JSON invariant setting reports the configuration field", () => {
  const [chain, ...otherChains] = settings().chains
  const invariant = chain?.monitor?.invariants?.[0]
  const check = invariant?.checks[0]
  if (!invariant || !check) throw new Error("Missing invariant")
  expect(() =>
    validateConfig(
      {
        chains: [
          {
            ...chain,
            monitor: {
              invariants: [
                {
                  ...invariant,
                  checks: [{ ...check, settings: { threshold: 1n } }],
                },
              ],
            },
          },
          ...otherChains,
        ],
      },
      "/fixture",
    ),
  ).toThrowErrorMatchingSnapshot()
})

test("missing checks, invalid commands, endpoints, and out-of-range operational limits fail safely", () => {
  const config = settings()
  const [chain] = config.chains
  if (!chain) throw new Error("Missing source chain")
  expect(() =>
    validateConfig({ ...config, freshnessMs: 0 }, "/fixture"),
  ).toThrowErrorMatchingSnapshot()
  expect(() =>
    validateConfig(
      {
        ...config,
        chains: [{ ...chain, rpc: "private:invalid-credential" }],
      },
      "/fixture",
    ),
  ).toThrowErrorMatchingSnapshot()
  expect(() =>
    validateConfig(
      {
        ...config,
        chains: [{ ...chain, retry: { initialDelayMs: 1000, maxDelayMs: 10 } }],
      },
      "/fixture",
    ),
  ).toThrowErrorMatchingSnapshot()
  expect(() =>
    validateConfig(
      {
        ...config,
        chains: [
          {
            ...chain,
            checks: [
              {
                id: "issuance",
                intervalMs: 10,
                command: { runtime: "exec", entry: "run" },
              },
            ],
          },
        ],
      },
      "/fixture",
    ),
  ).toThrowErrorMatchingSnapshot()
  expect(() =>
    validateConfig(
      {
        ...config,
        chains: [
          {
            ...chain,
            checks: [
              {
                id: "script",
                intervalMs: 10,
                command: { runtime: "exec", entry: "run", args: "bad" },
              },
            ],
          },
        ],
      },
      "/fixture",
    ),
  ).toThrowErrorMatchingSnapshot()
  expect(() =>
    validateConfig(
      { ...config, chains: [{ ...chain, monitor: undefined }] },
      "/fixture",
    ),
  ).toThrowErrorMatchingSnapshot()
  expect(() =>
    validateConfig({ ...config, chains: [chain] }, "/fixture"),
  ).toThrowErrorMatchingSnapshot()
})

test("proposal and vote permissions are independently enforced for live cross-chain rules", () => {
  const config = settings()
  const [monitored, governance] = config.chains
  if (!monitored || !governance?.governance) throw new Error("Missing chain")
  expect(validateConfig(config, "/fixture").dryRun).toBe(true)

  config.dryRun = false
  expect(() =>
    validateConfig(config, "/fixture"),
  ).toThrowErrorMatchingSnapshot()
  governance.governance.allowProposal = true
  expect(() =>
    validateConfig(config, "/fixture"),
  ).toThrowErrorMatchingSnapshot()
  governance.governance.allowVote = true
  governance.governance.proxyFor = "fixture-account"
  const dryRun = validateConfig({ ...config, dryRun: true }, "/fixture")
  expect(dryRun.chains[1]?.governance).toMatchObject({
    proxyFor: "fixture-account",
  })
  expect(dryRun.chains[1]?.governance?.signer).toBeUndefined()
  expect(() =>
    validateConfig(config, "/fixture"),
  ).toThrowErrorMatchingSnapshot()
  governance.governance.signer = {
    secretEnv: "PROXY_KEY",
  }
  expect(validateConfig(config, "/fixture").dryRun).toBe(false)

  const action = config.rules?.[0]?.actions[0]
  if (action?.kind !== "pause") throw new Error("Missing Pause rule")
  governance.governance.allowProposal = false
  action.propose = false
  expect(validateConfig(config, "/fixture").rules[0]?.actions[0]).toMatchObject(
    { vote: "aye", propose: false },
  )

  const invariant = monitored.monitor?.invariants?.[0]?.checks[0]
  if (!invariant) throw new Error("Missing invariant")
  expect(invariant.category).toBe("accounting")
})

test("checks and notifiers cannot request signing or Bun option variables", () => {
  const config = settings()
  const targetChain = config.chains[1]
  if (!targetChain?.governance) throw new Error("Missing target chain")
  targetChain.governance.signer = {
    secretEnv: "PROXY_KEY",
  }
  targetChain.checks = [
    {
      id: "probe",
      intervalMs: 1000,
      command: { runtime: "bun", entry: "probe.ts", env: ["proxy_key"] },
    },
  ]
  expect(() =>
    validateConfig(config, "/fixture"),
  ).toThrowErrorMatchingSnapshot()
  const [check] = targetChain.checks
  if (!check) throw new Error("Missing executable check")
  check.command.env = ["NOTIFIER_TOKEN"]
  config.chatProviders = [
    {
      id: "notify",
      kind: "script",
      command: { runtime: "bun", entry: "notify.ts" },
      credentialEnv: ["NOTIFIER_TOKEN"],
    },
  ]
  expect(() =>
    validateConfig(config, "/fixture"),
  ).toThrowErrorMatchingSnapshot()
  targetChain.checks = []
  const [notification] = config.chatProviders
  if (notification?.kind !== "script") throw new Error("Missing notifier")
  notification.command.env = ["chat_token"]
  config.chatProviders.push({
    id: "chat",
    kind: "slack",
    botTokenEnv: "CHAT_TOKEN",
  })
  expect(() =>
    validateConfig(config, "/fixture"),
  ).toThrowErrorMatchingSnapshot()
  notification.command.env = []
  notification.credentialEnv = ["BUN_OPTIONS"]
  expect(() =>
    validateConfig(config, "/fixture"),
  ).toThrowErrorMatchingSnapshot()
})

test("Bun subprocesses use explicit environments and skip automatic env-file loading", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-fellow-env-"))
  try {
    await writeFile(
      join(directory, ".env"),
      "FILE_SECRET=fixture-file-secret\n",
    )
    const entry = join(directory, "probe.ts")
    await writeFile(
      entry,
      `console.log(JSON.stringify({
      signing: Boolean(process.env.PROXY_KEY), file: Boolean(process.env.FILE_SECRET),
      notifier: Boolean(process.env.NOTIFIER_TOKEN),
    }))`,
    )
    const config = validateConfig(
      {
        ...settings(),
        chatProviders: [
          {
            id: "notify",
            kind: "script",
            command: {
              runtime: "bun",
              entry: "./probe.ts",
            },
            credentialEnv: ["NOTIFIER_TOKEN"],
          },
        ],
      },
      directory,
    )
    const notification = config.chatProviders[0]
    if (notification?.kind !== "script") throw new Error("Missing notifier")
    const notifier = notificationInvocation(notification, {
      PROXY_KEY: "signer",
      NOTIFIER_TOKEN: "fixture",
    })
    for (const [invocation, receivesToken] of [
      [notifier, true],
      [monitorInvocation(entry), false],
    ] as const) {
      const child = Bun.spawn(invocation.argv, {
        cwd: invocation.cwd,
        env: invocation.env,
        stdout: "pipe",
      })
      expect(JSON.parse(await child.stdout.text())).toEqual({
        signing: false,
        file: false,
        notifier: receivesToken,
      })
      expect(await child.exited).toBe(0)
    }
  } finally {
    await rm(directory, { recursive: true })
  }
})

test.each(["executable", "general", "migration-health"] as const)(
  "Pause rejects the %s source in dry-run and live modes",
  (sourceKind) => {
    const config = settings()
    const [chain] = config.chains
    const invariant = chain?.monitor?.invariants?.[0]?.checks[0]
    if (!chain || !invariant) throw new Error("Missing accounting fixture")
    if (sourceKind === "executable") {
      delete chain.monitor
      chain.checks = [
        {
          id: invariant.id,
          command: { runtime: "bun", entry: "check.ts" },
          intervalMs: 500,
        },
      ]
    } else invariant.category = sourceKind
    for (const dryRun of [true, false])
      expect(() =>
        validateConfig({ ...config, dryRun }, "/fixture"),
      ).toThrowErrorMatchingSnapshot()
  },
)

function balanceConfig(balanceOutliers: BalancePolicy) {
  return validateConfig(
    {
      chains: [
        {
          genesis: source,
          label: "Source",
          rpc: "ws://localhost:9944",
          monitor: { balanceOutliers },
        },
      ],
    },
    import.meta.dir,
  )
}

test("a balance decrease needs an exact positive base-unit amount and no training options", () => {
  const max = (2n ** 128n - 1n).toString()
  const config = balanceConfig({ minimumDecrease: max })
  const chain = config.chains[0]
  if (!chain) throw new Error("Missing balance monitor")
  expect(monitorConfig(config, chain).balanceOutliers).toEqual({
    minimumDecrease: max,
  })
  for (const value of ["0", "01", "0.1", "-1", (2n ** 128n).toString()])
    expect(() => balanceConfig({ minimumDecrease: value })).toThrow()
  expect(() =>
    balanceConfig({ minimumDecrease: "1", windowBlocks: 1 }),
  ).toThrow()
})

test("percentile settings require a usable training window in the owner configuration", () => {
  const policy = {
    windowBlocks: 2,
    trainingWindows: 10,
    minimumTail: 1,
    maxTrainingLagBlocks: 0,
  }
  expect(() => balanceConfig(policy)).toThrow()
  expect(() =>
    balanceConfig({ ...policy, burstPercentile: "90" }),
  ).not.toThrow()
  expect(() => balanceConfig({ ...policy, burstPercentile: "91" })).toThrow()
  expect(() =>
    balanceConfig({
      ...policy,
      sizePercentile: "95",
      windowBlocks: Number.MAX_SAFE_INTEGER,
    }),
  ).toThrow()
})
