import { expect, test } from "bun:test"
import {
  assetHubGenesis,
  relayGenesis,
} from "../../src/chain/polkadot-genesis.ts"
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
import { renderNotification } from "../../src/notifications/message.ts"

const source = { hash: `0x${"ab".repeat(32)}`, number: 42 } as const
const replacement = { hash: `0x${"cd".repeat(32)}`, number: 42 } as const

function frame(
  sequence: number,
  branch: EventFrame["branch"],
  live = true,
): Extract<EventFrame, { transfer: unknown }> {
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
  withStatistics: boolean | "decrease" = false,
  withRelay = false,
) {
  const balanceOutliers =
    withStatistics === "decrease"
      ? { minimumDecrease: "20", notificationId: "statistics" }
      : {
          sizePercentile: "99.5",
          windowBlocks: 10,
          trainingWindows: 10,
          minimumTail: 1,
          maxTrainingLagBlocks: 10,
          notificationId: "statistics",
        }
  const invariants = [
    {
      module: "checks/demo.ts",
      checks: [{ id: "accounting", category: "accounting" as const }],
    },
  ]
  return validateConfig(
    {
      chains: [
        {
          genesis: assetHubGenesis,
          label: "Asset Hub",
          rpc: "ws://localhost:9944",
          monitor: {
            largeTransfers: { minimumDot: "1", notificationId },
            ...(withStatistics && { balanceOutliers }),
            invariants,
          },
        },
        ...(withRelay
          ? [
              {
                genesis: relayGenesis,
                label: "Relay",
                rpc: "ws://localhost:9945",
                monitor: { balanceOutliers, invariants },
              },
            ]
          : []),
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
  const routed = {
    eventDelivery: [{ genesis: assetHubGenesis, fixedTransferRoute: route }],
  } as const
  const shadow = { eventDelivery: [{ genesis: assetHubGenesis }] } as const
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
  const [fixedTransferRoute, statisticalRoute] = config.notifications
  const original = frame(1, "selected")
  const statistical = statisticalFrame(2)

  expect(handleResult(core, config, original, 1)).toBe(true)
  expect(handleResult(core, config, statistical, 2)).toBe(true)
  expect(handleResult(core, config, statistical, 3)).toBe(false)
  const claimFixed = claimNotification(core, 4, {
    eventDelivery: [{ genesis: assetHubGenesis, fixedTransferRoute }],
  })
  expect(claimFixed?.request).toMatchObject({
    destination: "ops",
    notice: { transfer: original.transfer },
  })
  expect(
    claimNotification(core, 5, {
      eventDelivery: [{ genesis: assetHubGenesis, fixedTransferRoute }],
    }),
  ).toBeNull()
  const claimOutlier = claimNotification(core, 6, {
    eventDelivery: [{ genesis: assetHubGenesis, statisticalRoute }],
  } as const)
  expect(claimOutlier?.request).toMatchObject({
    destination: "statistics-room",
    notice: { outlier: statistical.outlier },
  })
  expect(core.db.select().from(incidents).all()).toEqual([])
})

function statisticalFrame(
  sequence: number,
  branch: EventFrame["branch"] = "selected",
): Extract<EventFrame, { outlier: unknown }> {
  const original = frame(sequence, branch)
  const { transfer, minimum: _minimum, ...envelope } = original
  return {
    ...envelope,
    id: `statistical-${sequence}`,
    outlier: {
      kind: "balance-change",
      scoringStart: 40,
      account: transfer.from,
      before: transfer.amount,
      after: "0",
      baseline: {
        revision: "test",
        start: 1,
        end: { ...replacement, number: 39 },
      },
      size: { samples: 1000, percentile: "99.5", cutoff: "10000000000" },
    },
  }
}

test("decrease notices require the matching policy route and show the observed net loss", () => {
  const core = openCoreDatabase(":memory:")
  try {
    const config = settings(undefined, "ops", "decrease")
    const route = config.notifications.find((n) => n.id === "statistics")
    const event = {
      ...statisticalFrame(1),
      outlier: {
        kind: "balance-decrease",
        account: "Alice",
        before: "100",
        after: "80",
        minimum: "20",
      },
    } as const
    handleResult(core, config, event, 1)
    expect(
      claimNotification(core, 2, {
        eventDelivery: [{ genesis: assetHubGenesis, statisticalRoute: route }],
      }),
    ).toBeNull()
    const delivery = claimNotification(core, 3, {
      eventDelivery: [{ genesis: assetHubGenesis, decreaseRoute: route }],
    })?.request
    if (!delivery) throw new Error("Missing balance decrease notice")
    expect(renderNotification(delivery).split("\n").slice(0, 6)).toEqual([
      "Native balance decrease",
      `Asset Hub ${assetHubGenesis}`,
      "Account Alice",
      "Free plus reserved changed from 100 to 80 base units",
      "Decrease 20 base units (minimum 20 base units)",
      `Observed block #42 ${source.hash}`,
    ])
  } finally {
    core.close()
  }
})

test("statistical notices and corrections require readiness from their own chain", () => {
  using core = {
    ...openCoreDatabase(":memory:"),
    [Symbol.dispose]() {
      this.close()
    },
  }
  const config = settings("review", "ops", true, true)
  const statisticalRoute = config.notifications.find(
    ({ id }) => id === "statistics",
  )
  const initial = statisticalFrame(1)
  const relay = { ...initial, genesis: relayGenesis } as const
  handleResult(core, config, relay, 1)
  handleResult(core, config, initial, 2)
  const readyAssetHub = {
    eventDelivery: [{ genesis: assetHubGenesis, statisticalRoute }],
  } as const
  const readyRelay = {
    eventDelivery: [{ genesis: relayGenesis, statisticalRoute }],
  } as const
  const assetHubNotice = claimNotification(core, 3, readyAssetHub)?.request
  if (!assetHubNotice) throw new Error("Missing Asset Hub notice")
  expect(assetHubNotice.genesis).toBe(assetHubGenesis)
  finishNotification(
    core,
    assetHubNotice.attemptId,
    { status: "delivered" },
    undefined,
    4,
  )
  handleResult(core, config, statisticalFrame(2, "orphaned"), 5)
  const relayNotice = claimNotification(core, 6, readyRelay)?.request
  if (!relayNotice) throw new Error("Missing relay notice")
  expect(relayNotice).toMatchObject({
    genesis: relayGenesis,
    notice: { change: "initial" },
  })
  expect(renderNotification(relayNotice).split("\n").slice(0, 5)).toEqual([
    "Native balance change outlier",
    `Relay ${relayGenesis}`,
    "Account Alice",
    "Balance changed from 12500000000 to 0 base units",
    "Magnitude cutoff 10000000000 base units",
  ])
  expect(claimNotification(core, 7, readyRelay)).toBeNull()
  expect(
    claimNotification(core, 8, {
      eventDelivery: [{ genesis: assetHubGenesis }],
    })?.request,
  ).toMatchObject({
    genesis: assetHubGenesis,
    notice: {
      change: "orphaned",
      originalDeliveryId: assetHubNotice.deliveryId,
    },
  })
})
