import { expect, test } from "bun:test"
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { execPath } from "node:process"
import { fileURLToPath } from "node:url"
import { runCli as runServiceCli } from "../src/main.ts"

const projectRoot = fileURLToPath(new URL("..", import.meta.url))

function runCli(...args: string[]) {
  return Bun.spawnSync([execPath, "run", "start", ...args], {
    cwd: projectRoot,
  })
}

test("the start script shows help", () => {
  const result = runCli("--help")

  expect(result.exitCode).toBe(0)
  expect(result.stdout.toString()).toContain("agent-fellow [options]")
  expect(result.stdout.toString()).toContain("--dry-run")
})

test("--dry-run overrides live configuration before requiring signing credentials", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-fellow-cli-"))
  const path = join(directory, "service.ts")
  const genesis = `0x${"3".repeat(64)}`
  const config = {
    dryRun: false,
    chains: [
      {
        genesis,
        label: "Test governance",
        rpc: "ws://localhost:9944",
        governance: { track: 0, allowProposal: true, proxyFor: "member" },
        monitor: { invariants: [{ id: "issuance", module: "check.ts" }] },
      },
    ],
    rules: [
      {
        id: "pause",
        sourceGenesis: genesis,
        checkId: "issuance",
        status: "error",
        actions: [
          {
            kind: "pause",
            targetGenesis: genesis,
            propose: true,
            proposal: { id: "pause" },
          },
        ],
      },
    ],
  }
  try {
    await writeFile(path, `export default ${JSON.stringify(config)}`)
    const live = runCli("--config", path)
    expect(live.exitCode).toBe(1)
    expect(live.stderr.toString()).toContain("Signing configuration required")

    const modes: boolean[] = []
    const status = await runServiceCli(
      ["--config", path, "--dry-run"],
      async ({ config }) => {
        modes.push(config.dryRun)
      },
    )
    expect(status).toBe(0)
    expect(modes).toEqual([true])
  } finally {
    await rm(directory, { recursive: true })
  }
})

test("the start script rejects unknown arguments", () => {
  const result = runCli("--unknown")

  expect(result.exitCode).toBe(1)
  expect(result.stderr.toString()).toContain("Unknown argument: unknown")
})

test("live governance cannot be enabled by negating the dry-run flag", () => {
  const result = runCli("--no-dry-run")
  expect(result.exitCode).toBe(1)
  expect(result.stderr.toString()).toContain(
    "Set dryRun to false in the configuration to enable live governance",
  )
})

test("a dry-run flag after the argument terminator fails instead of being ignored", () => {
  const result = runCli("--config", "absent-config.ts", "--", "--dry-run")
  expect(result.exitCode).toBe(1)
  expect(result.stderr.toString()).toContain("Unexpected positional argument")
})

test("the start script resolves the config path from the caller's directory", async () => {
  const directory = await mkdtemp(join(projectRoot, "tests", "config path "))
  try {
    await writeFile(join(directory, "service.ts"), "export default {}")
    const result = Bun.spawnSync(
      [execPath, "run", "start", "--config", "./service.ts"],
      { cwd: directory },
    )

    expect(result.exitCode).toBe(1)
    expect(result.stderr.toString()).toContain(
      "Invalid configuration at chains",
    )
  } finally {
    await rm(directory, { recursive: true })
  }
})

test("the default invocation shows help without loading a service", () => {
  const result = runCli()
  expect(result.exitCode).toBe(0)
  expect(result.stdout.toString()).toContain("--config")
})

test("an absent or invalid configuration exits before trying to start the core", () => {
  const missingOption = runCli("--config")
  expect(missingOption.exitCode).toBe(1)
  const missingFile = Bun.spawnSync(
    [
      execPath,
      join(projectRoot, "src/main.ts"),
      "--config",
      "absent-config.ts",
    ],
    { cwd: projectRoot },
  )
  expect(missingFile.exitCode).toBe(1)
  expect(missingFile.stderr.toString()).toContain(
    "Could not load the configuration module",
  )
  expect(missingFile.stderr.toString()).not.toContain("absent-config.ts")
})

const fixture = join(projectRoot, "tests", "fixtures", "cli-service.ts")

test.each([
  { mode: "normal", signal: "SIGTERM", status: 0 },
  { mode: "startup", signal: "SIGINT", status: 0 },
  { mode: "shutdown-failure", signal: "SIGTERM", status: 1 },
] as const)(
  "a $mode service handles $signal and closes resources in reverse order",
  async ({ mode, signal, status }) => {
    const directory = await mkdtemp(join(tmpdir(), "agent-fellow-cli-"))
    try {
      await writeFile(join(directory, "service.ts"), validConfig)
      const child = Bun.spawn(
        [execPath, "--no-env-file", fixture, "--config", "service.ts"],
        {
          cwd: directory,
          env: { FIXTURE_START_MODE: mode },
          stdout: "pipe",
          stderr: "pipe",
          timeout: 3000,
        },
      )
      const reader = child.stdout
        .pipeThrough(new TextDecoderStream())
        .getReader()
      try {
        // No shutdown is requested until the child has installed its handlers and opened resources.
        const first =
          mode === "startup"
            ? "starting"
            : join(await realpath(directory), "data")
        let output = ""
        while (!output.includes("\n")) {
          const chunk = await reader.read()
          if (chunk.done) throw new Error("Service exited before startup")
          output += chunk.value
        }
        expect(output.trim()).toBe(first)
        child.kill(signal)
        for (;;) {
          const chunk = await reader.read()
          if (chunk.done) break
          output += chunk.value
        }
        expect(await child.exited).toBe(status)
        expect(output.trim().split("\n").slice(1)).toEqual([
          "closed-second",
          "closed-first",
        ])
        const log = await child.stderr.text()
        if (status === 0) {
          expect(log).toBe("")
        } else {
          expect(log).toContain("Service startup or execution failed")
          expect(log).not.toContain("private:fixture-shutdown-error")
        }
      } finally {
        if (child.exitCode === null) child.kill("SIGKILL")
        await child.exited
        reader.releaseLock()
      }
    } finally {
      await rm(directory, { recursive: true })
    }
  },
)

test("a partial startup failure closes the acquired resource and hides the raw exception", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-fellow-cli-"))
  try {
    await writeFile(join(directory, "service.ts"), validConfig)
    const child = Bun.spawn(
      [execPath, "--no-env-file", fixture, "--config", "service.ts"],
      {
        cwd: directory,
        env: { FIXTURE_START_MODE: "failure" },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 3000,
      },
    )
    const [status, output, log] = await Promise.all([
      child.exited,
      child.stdout.text(),
      child.stderr.text(),
    ])
    expect(status).toBe(1)
    expect(output.trim()).toBe("closed-first")
    expect(log).toContain("Service startup or execution failed")
    expect(log).not.toContain("private:fixture-error")
  } finally {
    await rm(directory, { recursive: true })
  }
})

const validConfig = `export default {
  chains: [{
    genesis: "0x" + "3".repeat(64), label: "Test governance", rpc: "ws://localhost:9944",
    governance: { track: 0 }
  }]
}`
