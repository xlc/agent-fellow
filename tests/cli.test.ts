import { expect, test } from "bun:test"
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { execPath } from "node:process"
import { fileURLToPath } from "node:url"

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
})

test("the start script rejects unknown arguments", () => {
  const result = runCli("--unknown")

  expect(result.exitCode).toBe(1)
  expect(result.stderr.toString()).toContain("Unknown argument: unknown")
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
