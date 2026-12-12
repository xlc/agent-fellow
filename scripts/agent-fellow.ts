import { existsSync } from "node:fs"
import { link, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { createInterface } from "node:readline/promises"
import { parseArgs } from "node:util"
import {
  matrixBaseUrl,
  validateChatDestination,
} from "../src/notifications/destinations.ts"
import type { StarterChat, StarterOptions } from "../src/operator/starter.ts"

type Mode = "bundled" | "external"
type Ask = (question: string) => Promise<string>
type Container = {
  Service: string
  State: string
  Health?: string
  ExitCode?: number
}

const environmentKey = /^[A-Z_][A-Z0-9_]*$/i
const operatorExec = [
  "exec",
  "-T",
  "agent-fellow",
  "bun",
  "--no-env-file",
  "scripts/operator-container.ts",
]
const operatorRun = ["run", "--rm", "--no-deps", "-T"]

const commandUsage = `Usage: agent-fellow <command> [--external]
  setup              Configure and start the Compose deployment
  status [--json]    Show container state and monitor results
  test-chat <route>  Send one test message to a configured chat route
  logs               Follow the service logs
  stop               Stop the stack and keep its volumes

Run from the agent-fellow checkout or operator bundle. The default mode uses
bundled nodes. Use --external with a hand-written config for an existing node.`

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
    [...base, "ps", "--all", "--format", "json"],
    env,
  )
  if (output === null) return 1
  // Compose releases use either one JSON array or one object per line.
  const records: Container[] = output.startsWith("[")
    ? JSON.parse(output)
    : output
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
  const containers = records.map(({ Service, State, Health, ExitCode }) => ({
    Service,
    State,
    Health,
    ExitCode,
  }))
  const running = containers.some(
    ({ Service, State }) => Service === "agent-fellow" && State === "running",
  )
  const status = [...base, ...operatorExec, "status"]
  if (json) {
    let monitor: object | null = null
    if (running) {
      try {
        const summary = await dockerOutput([...status, "--json"], env)
        const parsed: unknown = summary ? JSON.parse(summary) : null
        if (
          parsed &&
          typeof parsed === "object" &&
          "chains" in parsed &&
          Array.isArray(parsed.chains)
        )
          monitor = parsed
      } catch {
        // The container snapshot remains useful when the service summary fails.
      }
    }
    console.log(JSON.stringify({ containers, monitor }, null, 2))
    if (running && monitor === null) {
      console.error("Could not read monitor status.")
      return 1
    }
    return 0
  }
  for (const { Service, State, Health, ExitCode } of containers) {
    const details = Health || (State === "exited" ? `exit ${ExitCode}` : "")
    console.log(`${Service}: ${State}${details ? ` (${details})` : ""}`)
  }
  if (running) return docker(status, env)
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

function compose(mode: Mode) {
  const args = ["compose", "-f", "compose.yaml"]
  if (mode === "bundled") args.push("-f", "compose.override.yaml")
  return args
}

async function saveConfig(path: string, mode: Mode, options: StarterOptions) {
  // Publish the whole file atomically and fail if another writer created it first.
  const temporary = await mkdtemp(join(dirname(path), ".agent-fellow-"))
  try {
    const config = join(temporary, "config.ts")
    await writeFile(
      config,
      `// agent-fellow deployment: ${mode}\nimport { assetHubStarter } from "./src/operator/starter.ts"\n\nexport default assetHubStarter(${JSON.stringify(options, null, 2)})\n`,
      { mode: 0o644 },
    )
    await link(config, path)
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

async function rpcOptions(ask: Ask, credentialFile: string) {
  const endpoint = await ask(
    "Asset Hub WebSocket RPC URL or credential variable name: ",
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

async function chatOptions(
  ask: Ask,
  credentialFile: string,
): Promise<StarterChat | undefined> {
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
      "Run setup in a terminal. For unattended starts, prepare config.ts and run Docker Compose directly.",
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
        await ask("Asset Hub node: bundled or existing RPC? [bundled] ")
      ).toLowerCase()
      if (node === "existing") mode = "external"
      else if (node && node !== "bundled")
        throw new Error("Choose bundled or existing for the Asset Hub node.")
    }
    const options: StarterOptions | null = existing
      ? null
      : {
          ...(mode === "external" ? await rpcOptions(ask, credentialFile) : {}),
          chat: await chatOptions(ask, credentialFile),
        }
    console.log(
      `${existing ? "Reuse" : "Create"} ${path} for ${mode === "bundled" ? "the bundled Asset Hub and relay nodes" : "an existing Asset Hub node"}.`,
    )
    const confirmed = (await ask("Start the deployment? [Y/n] ")).toLowerCase()
    if (confirmed && confirmed !== "y" && confirmed !== "yes") return
    if (options) await saveConfig(path, mode, options)
    return mode
  } finally {
    prompt.close()
  }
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
  if (!existsSync("compose.yaml") || !existsSync("deploy/Dockerfile"))
    throw new Error(
      "Run this command from the agent-fellow checkout or operator bundle.",
    )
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
  const env = { ...process.env, AGENT_FELLOW_CONFIG: path }
  if (command === "setup") {
    if (
      values.external &&
      saved.startsWith("// agent-fellow deployment: bundled\n")
    )
      throw new Error(
        "This config uses a bundled node. Set AGENT_FELLOW_CONFIG to a new path to set up an existing RPC endpoint.",
      )
    await doctor(env)
    const selected = await guidedConfig(path, mode, existing)
    if (!selected) return 0
    const base = compose(selected)
    const start = ["docker", ...base].join(" ")
    if (
      (await docker(
        [
          ...base,
          ...operatorRun,
          "--build",
          "agent-fellow",
          "check",
          ...(selected === "bundled" ? ["--local"] : []),
        ],
        env,
      )) !== 0
    )
      return 1
    if (selected === "bundled")
      console.log(
        "Waiting for the Asset Hub and relay nodes to synchronize. Rerun setup to resume checking.",
      )
    if ((await docker([...base, "up", "-d"], env)) !== 0) {
      console.error(`Check container state with ${start} ps -a.`)
      return 1
    }
    console.log("Waiting for startup checks and the first monitor result.")
    const code = await docker(
      [...base, ...operatorExec, "status", "--wait"],
      env,
    )
    console.log(
      `Status: ${start} exec -T agent-fellow bun --no-env-file scripts/operator-container.ts status\nLogs: ${start} logs -f agent-fellow\nStop: ${start} stop`,
    )
    return code
  }
  const base = compose(mode)
  if (command === "status") return showStatus(base, env, !!values.json)
  if (command === "test-chat" && route)
    return docker(
      [...base, ...operatorRun, "agent-fellow", "test-chat", route],
      env,
    )
  if (command === "logs")
    return docker([...base, "logs", "-f", "agent-fellow"], env)
  if (command === "stop") return docker([...base, "stop"], env)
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
