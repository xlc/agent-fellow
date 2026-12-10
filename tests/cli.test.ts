import { expect, test } from "bun:test"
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
