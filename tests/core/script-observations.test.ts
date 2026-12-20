import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openStateSource } from "../../src/chain/client.ts"
import { validateConfig } from "../../src/config.ts"
import {
  claimNotification,
  finishNotification,
  nextNotificationDue,
} from "../../src/core/actions.ts"
import { issueForResult } from "../../src/core/chat-commands.ts"
import {
  classifyScriptResults,
  invalidateScriptResults,
  recordScriptResult,
} from "../../src/core/script-observations.ts"
import { openCoreDatabase } from "../../src/db/core-repository.ts"
import { findingFingerprint } from "../../src/invariants/finding-fingerprint.ts"
import { type FixtureBlock, RpcFixture } from "../chain/rpc-fixture.ts"

test("a completed executable survives restart and dispatch waits for branch classification", async () => {
  const node = new RpcFixture()
  const genesis = node.base.hash
  const directory = mkdtempSync(join(tmpdir(), "fellow-script-"))
  const path = join(directory, "agent.sqlite")
  const config = validateConfig(
    {
      chains: [
        {
          genesis,
          rpc: "ws://fixture",
          label: "Test",
          checks: [
            {
              id: "external",
              intervalMs: 100,
              command: { runtime: "bun", entry: "check.ts" },
            },
          ],
        },
      ],
      rules: [
        {
          id: "alert",
          sourceGenesis: genesis,
          checkId: "external",
          status: "error",
          actions: [{ kind: "notify", notificationId: "ops" }],
        },
      ],
      chatProviders: [
        {
          id: "ops",
          kind: "script",
          command: { runtime: "bun", entry: "notify.ts" },
        },
      ],
      notifications: [{ id: "ops", providerId: "ops", destination: "local" }],
    },
    directory,
  )
  const signal = AbortSignal.timeout(4000)
  const source = await openStateSource(
    { expectedGenesisHash: genesis, provider: node.provider },
    signal,
  )
  const left = node.block(2, node.base)
  const right = node.block(3, node.base)
  async function select(block: FixtureBlock) {
    node.announce(block)
    node.select(block)
    for await (const event of source.heads(signal))
      if (event.kind === "best" && event.block.hash === block.hash) return
  }
  let core = openCoreDatabase(path)
  try {
    await select(left)
    const original = recordScriptResult(
      core,
      genesis,
      "external",
      "1",
      left,
      { kind: "evaluated", status: "error", message: "Violation" },
      Date.now(),
    )
    expect(nextNotificationDue(core)).toBeNull()
    expect(claimNotification(core, Date.now())).toBeNull()
    core.close()
    core = openCoreDatabase(path)
    // A finalized sibling can arrive before its best-head notification.
    const ahead = {
      genesisHash: genesis,
      getBestHead: () => left,
      getFinalizedHead: () => right,
      headerAt: source.headerAt.bind(source),
    }
    expect(await classifyScriptResults(core, config, ahead, signal)).toBe(false)
    expect(claimNotification(core, Date.now())).toBeNull()
    expect(await classifyScriptResults(core, config, source, signal)).toBe(true)
    invalidateScriptResults(core, genesis)
    expect(claimNotification(core, Date.now())).toBeNull()
    await classifyScriptResults(core, config, source, signal)
    const alert = claimNotification(core, Date.now())?.request
    if (!alert) throw new Error("Expected provisional alert")
    expect(alert.notice).toMatchObject({
      kind: "alert",
      resultId: original,
      block: { hash: left.hash },
    })
    finishNotification(
      core,
      alert.attemptId,
      { status: "delivered", receipt: { messageId: "test-id" } },
      undefined,
      Date.now(),
    )
    core.close()
    await select(right)
    core = openCoreDatabase(path)
    invalidateScriptResults(core)
    const replacement = recordScriptResult(
      core,
      genesis,
      "external",
      "1",
      right,
      { kind: "evaluated", status: "error", message: "Replacement violation" },
      Date.now(),
    )
    await classifyScriptResults(core, config, source, signal)
    expect(claimNotification(core, Date.now())?.request.notice).toMatchObject({
      kind: "correction",
      resultId: original,
      replacement: { hash: right.hash },
    })
    expect(
      core.native
        .query("SELECT orphaned,script_state FROM observations WHERE id=?")
        .get(original),
    ).toMatchObject({ orphaned: 1, script_state: "settled" })
    expect(claimNotification(core, Date.now())?.request.notice).toMatchObject({
      kind: "alert",
      resultId: replacement,
      block: { hash: right.hash },
      branch: { kind: "provisional" },
    })
    const healthy = recordScriptResult(
      core,
      genesis,
      "external",
      "1",
      right,
      { kind: "evaluated", status: "ok", message: "Pass" },
      Date.now(),
    )
    await classifyScriptResults(core, config, source, signal)
    node.finalize(right, [left])
    for await (const event of source.heads(signal))
      if (event.kind === "finalized" && event.block.hash === right.hash) break
    await classifyScriptResults(core, config, source, signal)
    expect(
      core.native
        .query("SELECT script_state FROM observations WHERE id=?")
        .get(healthy),
    ).toMatchObject({ script_state: "settled" })

    const record = (block: FixtureBlock, status: "error" | "warning" | "ok") =>
      recordScriptResult(
        core,
        genesis,
        "external",
        "1",
        block,
        { kind: "evaluated", status, message: status },
        Date.now(),
      )
    const violation = record(right, "error")
    await classifyScriptResults(core, config, source, signal)
    const delivered = claimNotification(core, Date.now())?.request
    if (delivered?.notice.kind !== "alert")
      throw new Error("Expected alert for the surviving violation")
    expect(delivered.notice.resultId).toBe(violation)
    finishNotification(
      core,
      delivered.attemptId,
      { status: "delivered", receipt: { messageId: "surviving" } },
      undefined,
      Date.now(),
    )

    const abandoned = node.block(4, right)
    const surviving = node.block(5, right)
    await select(abandoned)
    const orphanedPass = record(abandoned, "ok")
    await select(surviving)
    const continuedViolation = record(surviving, "error")
    await classifyScriptResults(core, config, source, signal)
    const observation = (id: string) =>
      core.native
        .query("SELECT incident_id,orphaned FROM observations WHERE id=?")
        .get(id)
    expect(observation(orphanedPass)).toMatchObject({ orphaned: 1 })
    expect(observation(continuedViolation)).toEqual(observation(violation))
    expect(claimNotification(core, Date.now())).toBeNull()

    const known = {
      ...config,
      knownIssues: [
        {
          id: "external-error",
          genesis,
          checkId: "external",
          revision: "1",
          status: "error" as const,
        },
      ],
    }
    const actionable = () => issueForResult(core, known, genesis, violation)
    expect(actionable()).toBeDefined()
    record(surviving, "warning")
    await classifyScriptResults(core, config, source, signal)
    expect(actionable()).toBeUndefined()
    // Rechecking the newer warning must not turn the older settled error into a current alert.
    invalidateScriptResults(core, genesis)
    expect(actionable()).toBeUndefined()
    await classifyScriptResults(core, config, source, signal)

    const [rule] = config.rules
    if (!rule) throw new Error("Missing notification rule")
    const reminders = validateConfig(
      {
        ...config,
        rules: [
          {
            ...rule,
            actions: [
              {
                kind: "notify",
                notificationId: "ops",
                repeat: { kind: "interval", intervalMs: 1 },
              },
            ],
          },
        ],
      },
      directory,
    )
    await Bun.sleep(2)
    await select(abandoned)
    const lateViolation = record(abandoned, "error")
    await select(surviving)
    await classifyScriptResults(core, reminders, source, signal)
    expect(observation(lateViolation)).toMatchObject({ orphaned: 1 })
    expect(claimNotification(core, Date.now())).toBeNull()

    const currentViolation = record(surviving, "error")
    await classifyScriptResults(core, reminders, source, signal)
    expect(claimNotification(core, Date.now())?.request.notice).toMatchObject({
      kind: "alert",
      resultId: currentViolation,
      isRepeated: true,
    })

    const fingerprint = findingFingerprint([[1, "reviewed"]])
    const issue = {
      id: "reviewed",
      genesis,
      checkId: "external",
      revision: "1",
      status: "error" as const,
      fingerprint,
    }
    const suppression = {
      ...config,
      knownIssues: [
        issue,
        { ...issue, id: "reviewed-older-revision", revision: "0" },
      ],
    }
    const recordReviewed = () =>
      recordScriptResult(
        core,
        genesis,
        "external",
        "1",
        surviving,
        {
          kind: "evaluated",
          status: "error",
          message: "Reviewed violation",
          fingerprint,
        },
        Date.now(),
      )
    recordReviewed()
    const latestPass = record(surviving, "ok")
    const reports: string[] = []
    const report = (result: { id: string }) => reports.push(result.id)
    await classifyScriptResults(core, suppression, source, signal, report)
    expect(reports).toEqual([latestPass])
    const latestViolation = recordReviewed()
    await classifyScriptResults(core, suppression, source, signal, report)
    expect(reports).toEqual([latestPass, latestViolation])
    expect(
      claimNotification(core, Date.now(), {
        knownIssues: suppression.knownIssues,
      }),
    ).toBeNull()

    const interrupted = recordReviewed()
    const next = node.block(6, surviving)
    const provisional = core.native.query<{ script_state: string }, [string]>(
      "SELECT script_state FROM observations WHERE id=?",
    )
    const advancing = {
      genesisHash: genesis,
      getBestHead: () =>
        provisional.get(interrupted)?.script_state === "provisional"
          ? next
          : surviving,
      getFinalizedHead: () => right,
      headerAt: source.headerAt.bind(source),
    }
    reports.length = 0
    // The result commits on the original tip before its direct child arrives.
    expect(
      await classifyScriptResults(core, suppression, advancing, signal, report),
    ).toBe(false)
    expect(reports).toEqual([])
    expect(
      await classifyScriptResults(core, suppression, advancing, signal, report),
    ).toBe(true)
    expect(reports).toEqual([interrupted])
  } finally {
    source.close()
    core.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
