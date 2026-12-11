import type { BlockRef } from "../chain/source.ts"
import {
  type Command,
  commandInvocation,
  notificationInvocation,
  type ScriptProvider,
} from "../config.ts"
import { renderNotification } from "../notifications/message.ts"
import {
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

export function runScriptNotification(
  provider: ScriptProvider,
  request: NotificationRequest,
  signal: AbortSignal,
  environment = process.env,
): Promise<NotificationResult> {
  const { operation, destination, deliveryId } = request
  const invocation = notificationInvocation(provider, environment)
  invocation.argv.push(operation, destination, deliveryId)
  if (operation === "send") invocation.argv.push(renderNotification(request))
  return runNotificationCommand(invocation, provider.command, operation, signal)
}

export function runBundledNotification(
  invocation: ReturnType<typeof commandInvocation>,
  limits: Pick<Command, "timeoutMs" | "maxOutputBytes">,
  request: NotificationRequest,
  signal: AbortSignal,
): Promise<NotificationResult> {
  return runNotificationCommand(
    invocation,
    limits,
    request.operation,
    signal,
    request,
  )
}

export function runPlainNotification(
  invocation: ReturnType<typeof commandInvocation>,
  limits: Pick<Command, "timeoutMs" | "maxOutputBytes">,
  destination: string,
  text: string,
  signal: AbortSignal,
) {
  return runNotificationCommand(invocation, limits, "send", signal, {
    destination,
    text,
  })
}

export function runScriptText(
  provider: ScriptProvider,
  destination: string,
  text: string,
  signal: AbortSignal,
) {
  const invocation = notificationInvocation(provider, process.env)
  invocation.argv.push("send", destination, crypto.randomUUID(), text)
  return runNotificationCommand(
    invocation,
    {
      ...provider.command,
      timeoutMs: Math.min(5000, provider.command.timeoutMs),
    },
    "send",
    signal,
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
