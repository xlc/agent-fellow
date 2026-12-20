import { existsSync } from "node:fs"
import { link, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { createInterface } from "node:readline/promises"
import { parseArgs } from "node:util"
import {
  matrixBaseUrl,
  validateChatDestination,
} from "../src/notifications/destinations.ts"
import {
  type DeploymentChat,
  type DeploymentOptions,
  polkadotNetworks,
} from "../src/operator/polkadot-config.ts"
import { composeArguments, managedOverride } from "../src/update/compose.ts"

type Mode = "bundled" | "external"
type Ask = (question: string) => Promise<string>
type Container = {
  ID: string
  Service: string
  State: string
  Health?: string
  ExitCode?: number
  OneOff: string
}

const environmentKey = /^[A-Z_][A-Z0-9_]*$/i
const operatorCommand = [
  "bun",
  "--no-env-file",
  "scripts/operator-container.ts",
]
const operatorRun = ["run", "--rm", "--no-deps", "-T"]
const containerFormat = `{"ID":{{json .ID}},"Service":{{json .Service}},"State":{{json .State}},"Health":{{json .Health}},"ExitCode":{{json .ExitCode}},"OneOff":{{json (.Label "com.docker.compose.oneoff")}}}`

const commandUsage = `Usage: agent-fellow <command> [--external]
  setup              Configure and start the Compose deployment
  start              Start the configured Compose deployment
  status [--json]    Show container state and monitor results
  test-chat <route>  Send one test message to a configured chat route
  logs               Follow the service logs
  stop               Stop the stack and keep its volumes

Run alongside compose.yaml. The default starts all five nodes and the monitor.
Use --external to configure existing RPC endpoints.`

async function docker(args: string[], env: NodeJS.ProcessEnv, quiet = false) {
  try {
    return await Bun.spawn(["docker", ...args], {
      env,
      stdin: quiet ? "ignore" : "inherit",
      stdout: quiet ? "ignore" : "inherit",
      stderr: quiet ? "ignore" : "inherit",
    }).exited
  } catch {
    return 1
  }
}

async function dockerOutput(args: string[], env: NodeJS.ProcessEnv) {
  const child = Bun.spawn(["docker", ...args], {
    env,
    stdout: "pipe",
    stderr: "inherit",
  })
  const [text, code] = await Promise.all([child.stdout.text(), child.exited])
  return code === 0 ? text.trim() : null
}

async function showStatus(
  base: string[],
  env: NodeJS.ProcessEnv,
  json: boolean,
) {
  const output = await dockerOutput(
    [...base, "ps", "--all", "--no-trunc", "--format", containerFormat],
    env,
  )
  if (output === null) return 1
  const records = output
    .split("\n")
    .filter(Boolean)
    .map((line): Container => JSON.parse(line))
    .filter(({ OneOff }) => OneOff.toLowerCase() !== "true")
  const containers = records.map(({ Service, State, Health, ExitCode }) => ({
    Service,
    State,
    Health,
    ExitCode,
  }))
  const running = records.find(
    ({ Service, State }) => Service === "agent-fellow" && State === "running",
  )
  const status = running && ["exec", running.ID, ...operatorCommand, "status"]
  if (json) {
    const monitor = status
      ? await dockerOutput([...status, "--json"], env)
          .then((summary) => {
            const parsed: { chains?: unknown } | null = summary
              ? JSON.parse(summary)
              : null
            return Array.isArray(parsed?.chains) ? parsed : null
          })
          .catch(() => null)
      : null
    console.log(JSON.stringify({ containers, monitor }, null, 2))
    if (status && monitor === null) {
      console.error("Could not read monitor status.")
      return 1
    }
    return 0
  }
  for (const { Service, State, Health, ExitCode } of containers) {
    const details = Health || (State === "exited" ? `exit ${ExitCode}` : "")
    console.log(`${Service}: ${State}${details ? ` (${details})` : ""}`)
  }
  if (status) return docker(status, env)
  console.log(
    containers.length
      ? "The monitor container is waiting or stopped."
      : "No deployment containers found. Run setup to start.",
  )
  return 0
}

async function doctor(env: NodeJS.ProcessEnv) {
  const version = await dockerOutput(
    ["compose", "version", "--short"],
    env,
  ).catch(() => null)
  const [, major, minor] = /^v?(\d+)\.(\d+)/.exec(version ?? "") ?? []
  if (
    !major ||
    !minor ||
    Number(major) < 2 ||
    (major === "2" && Number(minor) < 30)
  )
    throw new Error(
      "Install Docker with Compose 2.30 or newer, then rerun setup.",
    )
  if (
    (await docker(["info", "--format", "{{.ServerVersion}}"], env, true)) !== 0
  )
    throw new Error(
      "Start Docker and verify your user can reach its daemon, then rerun setup.",
    )
}

async function withConfig(
  path: string,
  command: (base: string[]) => Promise<number>,
) {
  const compose = composeArguments()
  if (existsSync(managedOverride) || !existsSync(path)) return command(compose)
  const directory = await mkdtemp(join(tmpdir(), "agent-fellow-compose-"))
  try {
    const override = join(directory, "compose.json")
    await writeFile(
      override,
      JSON.stringify({
        services: {
          "agent-fellow": {
            volumes: [
              {
                type: "bind",
                source: path.replaceAll("$", () => "$$"),
                target: "/opt/agent-fellow/config.ts",
                read_only: true,
                bind: { create_host_path: false },
              },
            ],
          },
        },
      }),
    )
    return await command([...compose, "-f", override])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function saveConfig(
  path: string,
  mode: Mode,
  options: DeploymentOptions,
) {
  // Publish the whole file atomically and fail if another writer created it first.
  const temporary = await mkdtemp(join(dirname(path), ".agent-fellow-"))
  try {
    const config = join(temporary, "config.ts")
    await writeFile(
      config,
      `// agent-fellow deployment: ${mode}\nimport { polkadotMonitoringConfig } from "./src/operator/polkadot-config.ts"\n\nexport default polkadotMonitoringConfig(${JSON.stringify(options, null, 2)})\n`,
      { mode: 0o644 },
    )
    await link(config, path)
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

async function rpcOptions(ask: Ask, label: string, credentialFile: string) {
  const endpoint = await ask(
    `${label} WebSocket RPC URL or credential variable name: `,
  )
  if (environmentKey.test(endpoint)) {
    console.log(`Set ${endpoint} in ${credentialFile} before starting.`)
    return { rpcEnv: endpoint }
  }
  const url = URL.parse(endpoint)
  if (!/^wss?:\/\//i.test(endpoint) || !url || endpoint.includes("#"))
    throw new Error(
      "Enter a WebSocket URL beginning with ws:// or wss://, or enter an environment variable name.",
    )
  if (url.username || url.password || url.search)
    throw new Error(
      `Store credentialed RPC URLs in ${credentialFile} and enter the variable name.`,
    )
  return { rpc: endpoint }
}

async function rpcEndpoints(ask: Ask, credentialFile: string) {
  const endpoints: NonNullable<DeploymentOptions["endpoints"]> = {}
  for (const { id, label } of polkadotNetworks)
    endpoints[id] = await rpcOptions(ask, label, credentialFile)
  return endpoints
}

async function chatOptions(
  ask: Ask,
  credentialFile: string,
): Promise<DeploymentChat | undefined> {
  const kind = (
    await ask("Chat delivery: none, slack, telegram, or matrix? [none] ")
  ).toLowerCase()
  if (!kind || kind === "none") return
  if (kind !== "slack" && kind !== "telegram" && kind !== "matrix")
    throw new Error(
      "Choose none, slack, telegram, or matrix for chat delivery.",
    )
  const target = await ask(`${kind} destination ID: `)
  const destination = target.startsWith(`${kind}:`)
    ? target
    : `${kind}:${target}`
  if (!validateChatDestination(kind, destination))
    throw new Error(`Enter a valid destination ID for ${kind}.`)
  const key =
    kind === "matrix"
      ? "MATRIX_ACCESS_TOKEN"
      : `${kind.toUpperCase()}_BOT_TOKEN`
  const tokenEnv = (await ask(`Credential variable [${key}]: `)) || key
  if (!environmentKey.test(tokenEnv))
    throw new Error(
      "Use an environment variable name made of letters, digits, and underscores.",
    )
  console.log(`Set ${tokenEnv} in ${credentialFile} before starting.`)
  if (kind !== "matrix") return { kind, destination, tokenEnv }
  const baseUrl = matrixBaseUrl(await ask("Matrix homeserver URL: "))
  if (!baseUrl) throw new Error("Enter an HTTPS Matrix homeserver URL.")
  return { kind, destination, tokenEnv, baseUrl }
}

async function guidedConfig(path: string, mode: Mode, existing: boolean) {
  if (!process.stdin.isTTY)
    throw new Error(
      "Run setup in a terminal. For unattended starts, run docker compose up -d.",
    )
  const prompt = createInterface({
    input: process.stdin,
    output: process.stdout,
  })
  const stop = new AbortController()
  prompt.on("SIGINT", () => stop.abort())
  const ask = async (question: string) =>
    (await prompt.question(question, { signal: stop.signal })).trim()
  const credentialFile =
    process.env.AGENT_FELLOW_ENV_FILE || ".env.agent-fellow"
  try {
    if (!existing && mode === "bundled") {
      const node = (
        await ask(
          "Polkadot RPC endpoints: bundled nodes or existing RPCs? [bundled] ",
        )
      ).toLowerCase()
      if (node === "existing") mode = "external"
      else if (node && node !== "bundled")
        throw new Error("Choose bundled or existing RPCs.")
    }
    const options: DeploymentOptions | null = existing
      ? null
      : {
          endpoints:
            mode === "external"
              ? await rpcEndpoints(ask, credentialFile)
              : undefined,
          chat: await chatOptions(ask, credentialFile),
        }
    const target =
      mode === "bundled"
        ? "Agent Fellow and the five Polkadot nodes"
        : "Agent Fellow with existing RPC endpoints"
    const confirmed = (await ask(`Start ${target}? [Y/n] `)).toLowerCase()
    if (confirmed && confirmed !== "y" && confirmed !== "yes") return
    if (options?.endpoints || options?.chat)
      await saveConfig(path, mode, options)
    return mode
  } finally {
    prompt.close()
  }
}

async function startDeployment(
  path: string,
  mode: Mode,
  env: NodeJS.ProcessEnv,
) {
  const bundled = mode === "bundled"
  const setup = await withConfig(path, async (base) => {
    if (
      (await docker(
        [
          ...base,
          ...operatorRun,
          "agent-fellow",
          "check",
          ...(bundled ? ["--local"] : []),
        ],
        env,
      )) !== 0
    )
      return 1
    if (bundled)
      console.log("Waiting for all five Polkadot nodes to synchronize.")
    return docker(
      [...base, "up", "-d", ...(bundled ? [] : ["--no-deps", "agent-fellow"])],
      env,
    )
  })
  if (setup !== 0) {
    console.error("Check container state with docker compose ps -a.")
    return setup
  }
  console.log("Waiting for startup checks and monitor results.")
  const code = await docker(
    [
      ...composeArguments(),
      "exec",
      "-T",
      "agent-fellow",
      ...operatorCommand,
      "status",
      "--wait",
    ],
    env,
  )
  console.log(
    `Status: docker compose exec -T agent-fellow bun --no-env-file scripts/operator-container.ts status\nLogs: docker compose logs -f agent-fellow\nStop: docker compose stop${bundled ? "" : " agent-fellow"}`,
  )
  return code
}

async function run() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      external: { type: "boolean" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  })
  const [command, route, extra] = positionals
  if (values.help || !command) {
    console.log(commandUsage)
    return 0
  }
  if (!existsSync("compose.yaml"))
    throw new Error("Run this command from the directory with compose.yaml.")
  if (
    extra ||
    (command === "test-chat" ? !route : !!route) ||
    (values.json && command !== "status")
  )
    throw new Error(commandUsage)
  const path = resolve(process.env.AGENT_FELLOW_CONFIG || "config.ts")
  const existing = existsSync(path)
  const saved = existing ? await readFile(path, "utf8") : ""
  const mode =
    values.external ||
    saved.startsWith("// agent-fellow deployment: external\n")
      ? "external"
      : "bundled"
  const env = process.env
  const compose = composeArguments()
  if (command === "setup") {
    if (
      values.external &&
      saved.startsWith("// agent-fellow deployment: bundled\n")
    )
      throw new Error(
        "This config uses bundled nodes. Set AGENT_FELLOW_CONFIG to a new path to set up existing RPC endpoints.",
      )
    await doctor(env)
    const selected = await guidedConfig(path, mode, existing)
    return selected ? startDeployment(path, selected, env) : 0
  }
  if (command === "status") return showStatus(compose, env, !!values.json)
  if (command === "start")
    return withConfig(path, (base) =>
      docker(
        [
          ...base,
          "up",
          "-d",
          ...(mode === "external" ? ["--no-deps", "agent-fellow"] : []),
        ],
        env,
      ),
    )
  if (command === "test-chat" && route)
    return withConfig(path, (base) =>
      docker(
        [...base, ...operatorRun, "agent-fellow", "test-chat", route],
        env,
      ),
    )
  if (command === "logs")
    return docker([...compose, "logs", "-f", "agent-fellow"], env)
  if (command === "stop")
    return docker(
      [...compose, "stop", ...(mode === "external" ? ["agent-fellow"] : [])],
      env,
    )
  throw new Error(commandUsage)
}

try {
  process.exitCode = await run()
} catch (error) {
  if (error instanceof Error && error.name === "AbortError")
    process.exitCode = 130
  else {
    console.error(error instanceof Error ? error.message : "Setup failed.")
    process.exitCode = 1
  }
}
