import { afterEach, expect, test } from "bun:test"
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Command } from "../../src/config.ts"
import { runCheck } from "../../src/core/scripts.ts"

const genesis = `0x${"01".repeat(32)}` as const
const input = {
  genesis,
  label: "Test",
  checkId: "external",
  block: { hash: genesis, number: 23 },
}
const dirs: string[] = []
function fixture(source: string, opts: Partial<Command> = {}): Command {
  const cwd = mkdtempSync(join(tmpdir(), "fellow-check-"))
  dirs.push(cwd)
  const entry = join(cwd, "check.ts")
  writeFileSync(entry, source)
  return {
    runtime: "bun",
    entry,
    args: [],
    env: [],
    cwd,
    maxOutputBytes: 65536,
    timeoutMs: 2000,
    ...opts,
  }
}
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

test("runs a pinned check with argv, allowlisted environment and disabled env files", async () => {
  const command = fixture(
    `const input = await Bun.stdin.json()
    console.log(JSON.stringify({status:"warning", message:process.argv.at(-1),
    details:{input, allowed:process.env.ALLOWED, hidden:process.env.SIGNER ?? null, dotenv:process.env.DOTENV ?? null}}))`,
    { env: ["ALLOWED"], args: ["one argument"] },
  )
  writeFileSync(join(command.cwd, ".env"), "DOTENV=from-file")
  const result = await runCheck(command, input, AbortSignal.timeout(3000), {
    ALLOWED: "yes",
    SIGNER: "test-only",
  })
  expect(result).toEqual({
    kind: "evaluated",
    status: "warning",
    message: "one argument",
    details: { input, allowed: "yes", hidden: null, dotenv: null },
  })
})

test("returns bounded execution errors for invalid JSON, invalid UTF-8, failure and excessive output", async () => {
  for (const [source, kind] of [
    ['console.log("{}\\n{}")', "invalid-output"],
    [
      'console.log(JSON.stringify({kind:"evaluated",status:"ok",message:"wrong envelope"}))',
      "invalid-output",
    ],
    ["process.stdout.write(Uint8Array.of(255))", "invalid-output"],
    ['console.error("raw diagnostic"); process.exit(1)', "exit"],
    ['process.stdout.write("x".repeat(8192))', "output-limit"],
    ['process.stderr.write("x".repeat(8192))', "output-limit"],
  ] as const) {
    expect(
      await runCheck(
        fixture(source, { maxOutputBytes: 256 }),
        input,
        AbortSignal.timeout(3000),
      ),
    ).toEqual({
      kind: "execution-error",
      message: `Executable failed (${kind})`,
    })
  }
  const absent = fixture("", {
    runtime: "exec",
    entry: "/does-not-exist/fellow-check",
  })
  expect(
    await runCheck(absent, input, AbortSignal.timeout(3000)),
  ).toMatchObject({
    kind: "execution-error",
    message: "Executable failed (spawn)",
  })
})

test("reaps timed-out checks and propagates shutdown cancellation", async () => {
  const command = fixture("setInterval(() => {}, 1000)", { timeoutMs: 100 })
  expect(
    await runCheck(command, input, AbortSignal.timeout(3000)),
  ).toMatchObject({
    kind: "execution-error",
    message: "Executable failed (timeout)",
  })
  const stop = new AbortController()
  const cancellable = fixture(
    'import {writeFileSync,renameSync} from "node:fs"; writeFileSync("pid.tmp",String(process.pid)); renameSync("pid.tmp","started"); setInterval(() => {},1000)',
  )
  const run = runCheck(cancellable, input, stop.signal)
  const started = join(cancellable.cwd, "started")
  const deadline = AbortSignal.timeout(2000)
  while (!existsSync(started)) {
    deadline.throwIfAborted()
    await Bun.sleep(5)
  }
  const pid = Number(readFileSync(started, "utf8"))
  stop.abort(new Error("service stopping"))
  await expect(run).rejects.toThrowErrorMatchingSnapshot()
  expect(pid).toBeGreaterThan(0)
  expect(() => process.kill(pid, 0)).toThrow()
})

test.skipIf(process.platform === "win32")(
  "bounds a command whose child keeps the output pipe open after exit",
  async () => {
    const command = fixture("", {
      runtime: "exec",
      entry: "/bin/sh",
      args: [
        "-c",
        "(sleep 0.5 && echo late > completed) & echo started; exit 0",
      ],
      timeoutMs: 100,
    })
    expect(
      await runCheck(command, input, AbortSignal.timeout(3000)),
    ).toMatchObject({
      kind: "execution-error",
      message: "Executable failed (timeout)",
    })
    await Bun.sleep(550)
    expect(existsSync(join(command.cwd, "completed"))).toBe(false)
  },
)
