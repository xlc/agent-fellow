import { fileURLToPath } from "node:url"
import type { BlockRef } from "../chain/source.ts"
import {
  type Command,
  commandInvocation,
  notificationInvocation,
  type ScriptProvider,
} from "../config.ts"
import { renderNotification } from "../notifications/message.ts"
import {
  type NotificationInput,
  type NotificationRequest,
  type NotificationResult,
  notificationResultSchema,
} from "../notifications/protocol.ts"
import {
  type CheckOutcome,
  checkResultSchema,
  type Hex,
  type JsonValue,
} from "../types.ts"

type Failure =
  | "spawn"
  | "exit"
  | "output-limit"
  | "timeout"
  | "invalid-output"
  | "io"

class ScriptFailure extends Error {
  constructor(readonly kind: Failure) {
    super(`Executable failed (${kind})`)
  }
}

function spawnCommand(
  invocation: ReturnType<typeof commandInvocation>,
  input: JsonValue | undefined,
) {
  if (invocation.argv.some((arg) => !arg.isWellFormed() || arg.includes("\0")))
    throw new ScriptFailure("spawn")
  const stdin =
    input === undefined
      ? "ignore"
      : new TextEncoder().encode(`${JSON.stringify(input)}\n`)
  try {
    return Bun.spawn(invocation.argv, {
      cwd: invocation.cwd,
      env: invocation.env,
      stdin,
      stdout: "pipe",
      stderr: "pipe",
      detached: process.platform !== "win32",
    })
  } catch {
    throw new ScriptFailure("spawn")
  }
}

/** Execute an owner-configured command. Only a successful, bounded JSON response leaves this boundary. */
async function runJsonCommand(
  invocation: ReturnType<typeof commandInvocation>,
  limits: Pick<Command, "timeoutMs" | "maxOutputBytes">,
  input: JsonValue | undefined,
  signal: AbortSignal,
): Promise<unknown> {
  signal.throwIfAborted()
  const deadline = AbortSignal.timeout(limits.timeoutMs)
  const stop = AbortSignal.any([signal, deadline])
  const child = spawnCommand(invocation, input)
  const stdout = child.stdout.getReader()
  const stderr = child.stderr.getReader()
  const chunks: Uint8Array[] = []
  let remaining = limits.maxOutputBytes
  async function drain(reader: typeof stdout, retain: boolean) {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return
      remaining -= value.byteLength
      if (remaining < 0) throw new ScriptFailure("output-limit")
      if (retain) chunks.push(value)
    }
  }

  const stopped = Promise.withResolvers<never>()
  const onStop = () =>
    stopped.reject(
      signal.aborted ? signal.reason : new ScriptFailure("timeout"),
    )
  stop.addEventListener("abort", onStop, { once: true })
  try {
    if (stop.aborted) onStop()
    await Promise.race([
      Promise.all([child.exited, drain(stdout, true), drain(stderr, false)]),
      stopped.promise,
    ])
  } catch (error) {
    // A wrapper can exit while its workers still perform I/O on inherited pipes.
    if (process.platform !== "win32") {
      try {
        process.kill(-child.pid, "SIGKILL")
      } catch {
        child.kill("SIGKILL")
      }
    } else child.kill("SIGKILL")
    await Promise.allSettled([stdout.cancel(), stderr.cancel(), child.exited])
    signal.throwIfAborted()
    throw error instanceof ScriptFailure ? error : new ScriptFailure("io")
  } finally {
    stop.removeEventListener("abort", onStop)
  }
  if (child.exitCode !== 0) throw new ScriptFailure("exit")
  try {
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
    )
  } catch {
    throw new ScriptFailure("invalid-output")
  }
}

type CheckInput = {
  genesis: Hex
  label: string
  checkId: string
  block: Pick<BlockRef, "hash" | "number">
}

export async function runCheck(
  command: Command,
  input: CheckInput,
  signal: AbortSignal,
  environment = process.env,
): Promise<CheckOutcome> {
  try {
    const result = await runJsonCommand(
      commandInvocation(command, environment),
      command,
      input,
      signal,
    )
    const parsed = checkResultSchema.safeParse(result)
    if (!parsed.success) throw new ScriptFailure("invalid-output")
    return { kind: "evaluated", ...parsed.data }
  } catch (error) {
    signal.throwIfAborted()
    return {
      kind: "execution-error",
      message:
        error instanceof ScriptFailure
          ? error.message
          : "Executable check failed",
    }
  }
}

const logTimeoutMs = 5000
const bundledEntry = fileURLToPath(
  new URL("../../scripts/notify.ts", import.meta.url),
)

export function runScriptNotification(
  provider: ScriptProvider,
  request: NotificationInput,
  signal: AbortSignal,
  environment = process.env,
): Promise<NotificationResult> {
  const invocation = notificationInvocation(provider, environment)
  const { command } = provider
  if ("text" in request) {
    invocation.argv.push(
      "send",
      request.destination,
      crypto.randomUUID(),
      request.text,
    )
    const limits = {
      ...command,
      timeoutMs: Math.min(logTimeoutMs, command.timeoutMs),
    }
    return runNotificationCommand(invocation, limits, "send", signal)
  }
  const { operation, destination, deliveryId } = request
  invocation.argv.push(operation, destination, deliveryId)
  if (operation === "send") invocation.argv.push(renderNotification(request))
  return runNotificationCommand(invocation, command, operation, signal)
}

export function runBundledNotification(
  options: { cwd: string; env: Record<string, string> },
  request: NotificationInput,
  includeAck: boolean,
  signal: AbortSignal,
): Promise<NotificationResult> {
  const argv = [process.execPath, "--no-env-file", bundledEntry]
  if (includeAck) argv.push("--ack-button")
  const plain = "text" in request
  return runNotificationCommand(
    { ...options, argv },
    { timeoutMs: plain ? logTimeoutMs : 30_000, maxOutputBytes: 64 * 1024 },
    plain ? "send" : request.operation,
    signal,
    request,
  )
}

async function runNotificationCommand(
  invocation: ReturnType<typeof commandInvocation>,
  limits: Pick<Command, "timeoutMs" | "maxOutputBytes">,
  operation: NotificationRequest["operation"],
  signal: AbortSignal,
  input?: JsonValue,
): Promise<NotificationResult> {
  signal.throwIfAborted()
  try {
    const result = await runJsonCommand(invocation, limits, input, signal)
    const parsed = notificationResultSchema.safeParse(result)
    return parsed.success ? parsed.data : { status: "unknown" }
  } catch (error) {
    // A pre-spawn failure says nothing about an earlier send under reconciliation.
    if (
      error instanceof ScriptFailure &&
      error.kind === "spawn" &&
      operation === "send"
    )
      return { status: "permanent" }
    return { status: "unknown" }
  }
}
