import { expect, test } from "bun:test"
import {
  assetHubGenesis,
  relayGenesis,
} from "../../src/chain/polkadot-genesis.ts"
import { type Config, validateConfig } from "../../src/config.ts"
import {
  claimNotification,
  finishNotification,
  nextNotificationDue,
  recoverNotifications,
} from "../../src/core/actions.ts"
import { eventRoutes } from "../../src/core/event-notices.ts"
import { type EventFrame, PROTOCOL_VERSION } from "../../src/core/protocol.ts"
import { handleResult } from "../../src/core/rules.ts"
import {
  latestMonitorReceipt,
  openCoreDatabase,
} from "../../src/db/core-repository.ts"
import { actions, incidents } from "../../src/db/core-schema.ts"
import { renderNotification } from "../../src/notifications/message.ts"
import type { BalancePolicy } from "../../src/statistics/outliers.ts"
import { monitorReplayFixture } from "../fixtures/monitor-replay.ts"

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

function ready(config: Config, genesis = assetHubGenesis) {
  const chain = config.chains.find((c) => c.genesis === genesis)
  if (!chain) throw new Error("Missing fixture chain")
  return { eventDelivery: [eventRoutes(config, chain)] }
}

const training = {
  windowBlocks: 10,
  trainingWindows: 10,
  minimumTail: 1,
  maxTrainingLagBlocks: 10,
}
const percentile = { ...training, sizePercentile: "99.5" }
const decrease = { minimumDecrease: "20" }

function settings(
  notificationId?: string,
  policy?: BalancePolicy,
  destination = "ops",
) {
  const balanceOutliers = policy && { ...policy, notificationId: "statistics" }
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
            balanceOutliers,
            invariants,
          },
        },
        {
          genesis: relayGenesis,
          label: "Relay",
          rpc: "ws://localhost:9945",
          monitor: { balanceOutliers, invariants },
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
        { id: "statistics", providerId: "ops", destination: "statistics-room" },
      ],
    },
    ".",
  )
}

test("an inconclusive transfer lookup releases the waiting fork correction", () => {
  using core = openCoreDatabase(":memory:")
  const config = settings("review")
  const routed = ready(config)
  handleResult(core, config, frame(1, "selected"), 1)
  const initial = claimNotification(core, 2, routed)?.request
  if (!initial) throw new Error("Missing transfer alert")
  finishNotification(
    core,
    initial.attemptId,
    { status: "unknown" },
    undefined,
    3,
  )
  handleResult(core, config, frame(2, "orphaned"), 4)
  const lookup = claimNotification(core, 5, routed)?.request
  if (lookup?.operation !== "reconcile")
    throw new Error("Missing transfer lookup")
  finishNotification(
    core,
    lookup.attemptId,
    { status: "unknown" },
    undefined,
    6,
  )
  expect(claimNotification(core, 7, routed)?.request.notice).toMatchObject({
    change: "orphaned",
    originalDeliveryId: initial.deliveryId,
  })
})

test("transfer notices follow confirmed provider state through replay, uncertain sends and reinstatement", () => {
  using core = openCoreDatabase(":memory:")
  const config = settings("review")
  const routed = ready(config)
  const shadow = ready(settings())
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
  expect(
    renderNotification({ ...first, deliveryId: "transfer-1" }),
  ).toMatchSnapshot()
  handleResult(
    core,
    settings("review", undefined, "moved"),
    frame(4, "orphaned"),
    8,
  )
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

test("a fork correction only cancels its own transfer on a shared block", () => {
  using core = openCoreDatabase(":memory:")
  const config = settings("review")
  const first = frame(1, "selected")
  const other = {
    ...first,
    id: "other",
    transfer: { ...first.transfer, index: 10 },
  }
  handleResult(core, config, first, 1)
  handleResult(core, config, other, 1)
  handleResult(core, config, frame(2, "orphaned"), 2)
  expect(
    claimNotification(core, 3, ready(config))?.request.notice,
  ).toMatchObject({
    change: "initial",
    transfer: other.transfer,
  })
  expect(claimNotification(core, 3, ready(config))).toBeNull()
})

test("an event can share a check checkpoint only on the same block", () => {
  using core = openCoreDatabase(":memory:")
  const config = settings("review")
  const event = frame(2, "selected")
  handleResult(core, config, {
    ...monitorReplayFixture().result,
    checkId: "accounting",
    genesis: event.genesis,
    sequence: event.sequence,
    block: event.block,
  })
  for (const invalid of [
    frame(1, "selected"),
    { ...event, block: replacement, source: replacement },
  ]) {
    expect(() =>
      handleResult(core, config, invalid),
    ).toThrowErrorMatchingInlineSnapshot(`"Conflicting event checkpoint"`)
  }
  expect(handleResult(core, config, event)).toBe(true)
  expect(core.db.select().from(actions).all()).toHaveLength(1)
})

test("branch receipts preserve the original evidence and stop at finality", () => {
  using core = openCoreDatabase(":memory:")
  const config = settings("review")
  handleResult(core, config, frame(1, "selected"))
  const altered = { ...frame(2, "orphaned"), minimum: "1" }
  expect(() =>
    handleResult(core, config, altered),
  ).toThrowErrorMatchingInlineSnapshot(`"Invalid event branch update"`)
  expect(handleResult(core, config, frame(2, "finalized"))).toBe(true)
  expect(() =>
    handleResult(core, config, frame(3, "orphaned")),
  ).toThrowErrorMatchingInlineSnapshot(`"Invalid event branch update"`)
})

test("recovered and shadow matches are recorded without an action or source-block checkpoint confusion", () => {
  using core = openCoreDatabase(":memory:")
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
  using core = openCoreDatabase(":memory:")
  const config = settings("review", percentile)
  const transfers = ready(settings("review"))
  const statistics = ready(settings(undefined, percentile))
  const original = frame(1, "selected")
  const statistical = statisticalFrame(2)

  expect(handleResult(core, config, original, 1)).toBe(true)
  expect(handleResult(core, config, statistical, 2)).toBe(true)
  expect(handleResult(core, config, statistical, 3)).toBe(false)
  const claimFixed = claimNotification(core, 4, transfers)
  expect(claimFixed?.request).toMatchObject({
    destination: "ops",
    notice: { transfer: original.transfer },
  })
  expect(claimNotification(core, 5, transfers)).toBeNull()
  const bursts = ready(
    settings(undefined, { ...training, burstPercentile: "80" }),
  )
  expect(nextNotificationDue(core, bursts)).toBeNull()
  expect(claimNotification(core, 6, bursts)).toBeNull()
  const claimOutlier = claimNotification(core, 6, statistics)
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
  using core = openCoreDatabase(":memory:")
  const config = settings(undefined, decrease)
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
    claimNotification(core, 2, ready(settings(undefined, percentile))),
  ).toBeNull()
  const delivery = claimNotification(core, 3, ready(config))?.request
  if (!delivery) throw new Error("Missing balance decrease notice")
  expect(renderNotification(delivery).split("\n").slice(0, 6)).toEqual([
    "Native balance decrease",
    `Asset Hub ${assetHubGenesis}`,
    "Account Alice",
    "Free plus reserved changed from 100 to 80 base units",
    "Decrease 20 base units (minimum 20 base units)",
    `Observed block #42 ${source.hash}`,
  ])
})

test("statistical notices and corrections require readiness from their own chain", () => {
  using core = openCoreDatabase(":memory:")
  const config = settings("review", percentile)
  const initial = statisticalFrame(1)
  const relay = { ...initial, genesis: relayGenesis } as const
  handleResult(core, config, relay, 1)
  handleResult(core, config, initial, 2)
  const readyAssetHub = ready(config)
  const readyRelay = ready(config, relayGenesis)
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
  expect(claimNotification(core, 8, ready(settings()))?.request).toMatchObject({
    genesis: assetHubGenesis,
    notice: {
      change: "orphaned",
      originalDeliveryId: assetHubNotice.deliveryId,
    },
  })
})
