import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Notification } from "../../src/config.ts"
import { runNotification } from "../../src/core/scripts.ts"
import {
  type NotificationRequest,
  notificationRequestSchema,
  reconcileRequest,
} from "../../src/notifications/protocol.ts"

const genesis = `0x${"ab".repeat(32)}` as const
const send = {
  version: 1,
  operation: "send",
  deliveryId: "delivery",
  attemptId: "send-1",
  notificationId: "ops",
  destination: "original-room",
  genesis,
  label: "Chain",
  checkId: "issuance",
  revision: "v1",
  incidentId: "incident",
  notice: {
    kind: "alert",
    resultId: "result-1",
    block: { hash: genesis, number: 12 },
    status: "warning",
    message: "Imbalance",
    branch: { kind: "provisional" },
  },
} as const satisfies NotificationRequest

const dirs: string[] = []
function notifier(source: string): Notification {
  const cwd = mkdtempSync(join(tmpdir(), "fellow-notify-"))
  dirs.push(cwd)
  const entry = join(cwd, "notify.ts")
  writeFileSync(entry, source)
  return {
    id: "ops",
    destination: "new-room",
    credentialEnv: ["PROVIDER"],
    retry: { attempts: 2, initialDelayMs: 1, maxDelayMs: 50 },
    command: {
      runtime: "bun",
      cwd,
      entry,
      args: [],
      env: [],
      maxOutputBytes: 512,
      timeoutMs: 2000,
    },
  }
}
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})
test("reconciliation carries the original route, delivery, evidence and send attempt to the executable", async () => {
  const notification = notifier(`const r = await Bun.stdin.json()
    if(process.env.PROVIDER !== "fixture" || process.env.SIGNER || r.destination !== "original-room") process.exit(1)
    console.log(JSON.stringify(r.operation === "send" ? {status:"unknown"} :
      {status:"delivered",receipt:{messageId:[r.sendAttemptId,r.attemptId,r.notice.resultId].join("/")}}))`)
  const signal = AbortSignal.timeout(3000)
  const env = { PROVIDER: "fixture", SIGNER: "test-only" }
  expect(await runNotification(notification, send, signal, env)).toEqual({
    status: "unknown",
  })
  const reconcile = reconcileRequest(send, "lookup-2")
  expect(await runNotification(notification, reconcile, signal, env)).toEqual({
    status: "delivered",
    receipt: { messageId: "send-1/lookup-2/result-1" },
  })
  const correction: NotificationRequest = {
    ...send,
    deliveryId: "correction-1",
    notice: {
      kind: "correction",
      resultId: send.notice.resultId,
      block: send.notice.block,
      originalDeliveryId: send.deliveryId,
      originalReceipt: { messageId: "provider-id" },
      replacement: { hash: genesis, number: 13 },
    },
  }
  expect(notificationRequestSchema.parse(correction)).toEqual(correction)
})
test("a malformed or crashed send remains uncertain and a failed lookup cannot establish non-delivery", async () => {
  const signal = AbortSignal.timeout(3000)
  for (const output of [
    "process.exit(2)",
    'console.log("{}")',
    'console.log(JSON.stringify({status:"delivered",privateResponse:"raw"}))',
  ]) {
    expect(await runNotification(notifier(output), send, signal)).toEqual({
      status: "unknown",
    })
  }
  const missing = notifier("")
  missing.command.runtime = "exec"
  missing.command.entry = join(missing.command.cwd, "missing")
  expect(await runNotification(missing, send, signal)).toEqual({
    status: "permanent",
  })
  expect(
    await runNotification(missing, reconcileRequest(send, "lookup"), signal),
  ).toEqual({ status: "unknown" })
})

test("preserves an explicit retry delay and treats a timeout after spawn as uncertain", async () => {
  const signal = AbortSignal.timeout(3000)
  const retry = notifier(
    'console.log(JSON.stringify({status:"retryable",retryAfterMs:1730}))',
  )
  expect(await runNotification(retry, send, signal)).toEqual({
    status: "retryable",
    retryAfterMs: 1730,
  })
  const stall = notifier("setInterval(()=>{},1000)")
  stall.command.timeoutMs = 80
  expect(await runNotification(stall, send, signal)).toEqual({
    status: "unknown",
  })
})
