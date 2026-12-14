import { expect, test } from "bun:test"
import { assetHubGenesis } from "../../src/chain/polkadot-genesis.ts"
import { validateConfig } from "../../src/config.ts"
import {
  claimNotification,
  finishNotification,
  nextNotificationDue,
  recoverNotifications,
} from "../../src/core/actions.ts"
import { type EventFrame, PROTOCOL_VERSION } from "../../src/core/protocol.ts"
import { handleResult } from "../../src/core/rules.ts"
import {
  latestMonitorReceipt,
  openCoreDatabase,
} from "../../src/db/core-repository.ts"
import { actions, incidents } from "../../src/db/core-schema.ts"

const source = { hash: `0x${"ab".repeat(32)}`, number: 42 } as const
const replacement = { hash: `0x${"cd".repeat(32)}`, number: 42 } as const

function frame(
  sequence: number,
  branch: EventFrame["branch"],
  live = true,
): EventFrame {
  return {
    version: PROTOCOL_VERSION,
    genesis: assetHubGenesis,
    kind: "event",
    id: `event-${sequence}`,
    sequence,
    block: branch === "orphaned" || !live ? replacement : source,
    source: live ? source : { ...replacement, number: source.number - 1 },
    branch,
    live,
    minimum: "10000000000",
    transfer: {
      index: 1,
      phase: { type: "ApplyExtrinsic", value: 2 },
      from: "Alice",
      to: "Bob",
      amount: "12500000000",
    },
  }
}

function settings(
  notificationId?: string,
  destination = "ops",
  withStatistics = false,
) {
  return validateConfig(
    {
      chains: [
        {
          genesis: assetHubGenesis,
          label: "Asset Hub",
          rpc: "ws://localhost:9944",
          monitor: {
            largeTransfers: { minimumDot: "1", notificationId },
            ...(withStatistics && {
              transferOutliers: {
                sizePercentile: "99.5",
                windowBlocks: 10,
                trainingWindows: 10,
                minimumTail: 1,
                maxTrainingLagBlocks: 10,
                notificationId: "statistics",
              },
            }),
            invariants: [
              {
                module: "checks/demo.ts",
                checks: [{ id: "accounting", category: "accounting" }],
              },
            ],
          },
        },
      ],
      chatProviders: [
        {
          id: "ops",
          kind: "script",
          command: { runtime: "bun", entry: "ops.ts" },
        },
      ],
      notifications: [
        { id: "review", providerId: "ops", destination },
        ...(withStatistics
          ? [
              {
                id: "statistics",
                providerId: "ops",
                destination: "statistics-room",
              },
            ]
          : []),
      ],
    },
    ".",
  )
}

test("transfer notices follow confirmed provider state through replay, uncertain sends and reinstatement", () => {
  using core = {
    ...openCoreDatabase(":memory:"),
    [Symbol.dispose]() {
      this.close()
    },
  }
  const config = settings("review")
  const [route] = config.notifications
  const routed = { eventDelivery: { initialRoute: route } }
  const shadow = { eventDelivery: {} }
  const claim = (now: number) => claimNotification(core, now, routed)?.request
  function accept(request: NonNullable<ReturnType<typeof claim>>, now: number) {
    finishNotification(
      core,
      request.attemptId,
      { status: "delivered", receipt: { messageId: `${now}` } },
      undefined,
      now,
    )
  }
  const initial = frame(1, "selected")
  expect(handleResult(core, config, initial, 1)).toBe(true)
  expect(handleResult(core, config, initial, 2)).toBe(false)
  expect(claimNotification(core, 3)).toBeNull()
  expect(claimNotification(core, 3, shadow)).toBeNull()
  handleResult(core, config, frame(2, "orphaned"), 4)
  expect(claim(5)).toBeUndefined()
  handleResult(core, config, frame(3, "selected"), 6)
  const first = claim(7)
  if (!first) throw new Error("Expected initial event notice")
  expect(first.notice).toMatchObject({
    kind: "event",
    change: "initial",
    branch: "selected",
  })
  handleResult(core, settings("review", "moved"), frame(4, "orphaned"), 8)
  recoverNotifications(core, 9)
  const blockedMonitors = [assetHubGenesis] as const
  const uncertain = claimNotification(core, 10, {
    blockedMonitors,
  })?.request
  if (!uncertain) throw new Error("Expected original attempt reconciliation")
  expect(uncertain.operation).toBe("reconcile")
  expect(uncertain.deliveryId).toBe(first.deliveryId)
  accept(uncertain, 11)
  expect(nextNotificationDue(core, { ...routed, blockedMonitors })).toBeNull()
  expect(claimNotification(core, 12, { ...routed, blockedMonitors })).toBeNull()
  handleResult(core, config, frame(5, "selected"), 13)
  expect(nextNotificationDue(core, routed)).toBeNull()
  expect(claim(14)).toBeUndefined()
  handleResult(core, config, frame(6, "orphaned"), 15)
  expect(nextNotificationDue(core)).toBeNull()
  const correction = claimNotification(core, 16, shadow)?.request
  if (!correction) throw new Error("Expected orphan correction in shadow mode")
  expect(correction.destination).toBe("ops")
  expect(correction.notice).toMatchObject({
    kind: "event",
    change: "orphaned",
    originalDeliveryId: first.deliveryId,
  })
  handleResult(core, config, frame(7, "selected"), 17)
  accept(correction, 18)
  handleResult(core, config, frame(8, "finalized"), 19)
  const reinstatement = claim(20)
  if (!reinstatement) throw new Error("Expected reinstatement")
  expect(reinstatement.notice).toMatchObject({
    kind: "event",
    change: "reinstated",
    branch: "finalized",
  })
  accept(reinstatement, 21)
  expect(claim(22)).toBeUndefined()
  expect(core.db.select().from(incidents).all()).toEqual([])
  expect(
    core.db
      .select({ kind: actions.kind, status: actions.status })
      .from(actions)
      .all()
      .map(({ kind, status }) => `${kind}:${status}`)
      .sort(),
  ).toEqual([
    "correction:done",
    "correction:done",
    "correction:superseded",
    "notify:done",
  ])
})

test("recovered and shadow matches are recorded without an action or source-block checkpoint confusion", () => {
  using core = {
    ...openCoreDatabase(":memory:"),
    [Symbol.dispose]() {
      this.close()
    },
  }
  const recovered = frame(1, "finalized", false)
  handleResult(core, settings("review"), recovered)
  expect(latestMonitorReceipt(core, assetHubGenesis)).toEqual({
    sequence: 1,
    block: replacement,
  })
  handleResult(core, settings(), frame(2, "selected"))
  handleResult(core, settings("review"), frame(3, "orphaned"))
  handleResult(core, settings("review"), frame(4, "selected"))
  expect(core.db.select().from(actions).all()).toEqual([])
})

test("fixed and statistical findings on the same event retain independent routes and receipt identities", () => {
  using core = {
    ...openCoreDatabase(":memory:"),
    [Symbol.dispose]() {
      this.close()
    },
  }
  const config = settings("review", "ops", true)
  const [initialRoute, statisticalRoute] = config.notifications
  const original = frame(1, "selected")
  if (!("transfer" in original)) throw new Error("Expected fixed event fixture")
  const { transfer, minimum: _minimum, ...envelope } = original
  const statistical: EventFrame = {
    ...envelope,
    id: "statistical",
    sequence: 2,
    outlier: {
      kind: "transfer-size",
      scoringStart: 40,
      transfer,
      baseline: {
        revision: "test",
        start: 1,
        end: { ...replacement, number: 39 },
      },
      size: { samples: 1000, percentile: "99.5", cutoff: "10000000000" },
    },
  }

  expect(handleResult(core, config, original, 1)).toBe(true)
  expect(handleResult(core, config, statistical, 2)).toBe(true)
  expect(handleResult(core, config, statistical, 3)).toBe(false)
  const claimFixed = claimNotification(core, 4, {
    eventDelivery: { initialRoute },
  })
  expect(claimFixed?.request).toMatchObject({
    destination: "ops",
    notice: { transfer },
  })
  expect(
    claimNotification(core, 5, { eventDelivery: { initialRoute } }),
  ).toBeNull()
  const claimOutlier = claimNotification(core, 6, {
    eventDelivery: { statisticalRoute },
  })
  expect(claimOutlier?.request).toMatchObject({
    destination: "statistics-room",
    notice: { outlier: statistical.outlier },
  })
  expect(core.db.select().from(incidents).all()).toEqual([])
})
