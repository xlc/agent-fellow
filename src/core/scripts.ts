import type { BlockRef } from "../chain/source.ts"
import {
  type Command,
  commandInvocation,
  type Notification,
  notificationInvocation,
} from "../config.ts"
import {
  type NotificationRequest,
  type NotificationResult,
  notificationRequestSchema,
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
  input: JsonValue,
) {
  const stdin = new TextEncoder().encode(`${JSON.stringify(input)}\n`)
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
export async function runJsonCommand(
  invocation: ReturnType<typeof commandInvocation>,
  limits: Pick<Command, "timeoutMs" | "maxOutputBytes">,
  input: JsonValue,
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

export type CheckInput = {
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

export async function runNotification(
  notification: Notification,
  request: NotificationRequest,
  signal: AbortSignal,
  environment = process.env,
): Promise<NotificationResult> {
  signal.throwIfAborted()
  // A pre-spawn failure says nothing about an earlier send under reconciliation.
  const unsent = request.operation === "send" ? "permanent" : "unknown"
  const payload = notificationRequestSchema.safeParse(request)
  if (notification.id !== request.notificationId || !payload.success)
    return { status: unsent }
  try {
    const result = await runJsonCommand(
      notificationInvocation(notification, environment),
      notification.command,
      payload.data,
      signal,
    )
    const parsed = notificationResultSchema.safeParse(result)
    return parsed.success ? parsed.data : { status: "unknown" }
  } catch (error) {
    if (error instanceof ScriptFailure && error.kind === "spawn")
      return { status: unsent }
    return { status: "unknown" }
  }
}
