import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { validateConfig } from "../../src/config.ts"
import {
  cancelBeforeBroadcast,
  discardUnsignedAttempts,
  outstandingSubmissions,
  persistSignedAttempt,
  reserveGovernanceAttempt,
  selectPoll,
  settleGovernanceAttempt,
} from "../../src/core/governance-attempts.ts"
import {
  advancePause,
  GovernanceDispatcher,
  type VerifiedTarget,
} from "../../src/core/governance-dispatcher.ts"
import {
  eligiblePause,
  readyPauseClaims,
  recordPauseDecision,
} from "../../src/core/pause-plans.ts"
import { MonitorReadiness } from "../../src/core/protocol.ts"
import { handleResult } from "../../src/core/rules.ts"
import {
  classifyScriptResults,
  recordScriptResult,
} from "../../src/core/script-observations.ts"
import { openCoreDatabase } from "../../src/db/core-repository.ts"
import { actions } from "../../src/db/core-schema.ts"
import {
  type SubmissionClient,
  submitGovernanceStep,
} from "../../src/governance/executor.ts"
import type { GovernanceView } from "../../src/governance/proposals.ts"
import type { SubmissionEvidence } from "../../src/governance/reconcile.ts"
import { RpcFixture } from "../chain/rpc-fixture.ts"
import {
  monitorReplayFixture,
  otherGenesis,
} from "../fixtures/monitor-replay.ts"
import { loopback } from "../fixtures/service-rpc.ts"

const fixture = monitorReplayFixture()
function settings(targetGenesis: SubmissionEvidence["genesis"] = otherGenesis) {
  const { result } = fixture
  return validateConfig(
    {
      freshnessMs: 25,
      chains: [
        {
          genesis: result.genesis,
          label: "Source",
          rpc: "ws://source",
          monitor: {
            invariants: [
              {
                module: "check.ts",
                checks: [{ id: result.checkId, category: "accounting" }],
              },
            ],
          },
        },
        {
          genesis: targetGenesis,
          rpc: "ws://target",
          label: "Target",
          governance: { track: 19, allowProposal: true, allowVote: true },
        },
      ],
      rules: [
        {
          id: "owner",
          sourceGenesis: result.genesis,
          checkId: result.checkId,
          status: "error",
          actions: [
            {
              kind: "pause",
              targetGenesis,
              propose: true,
              vote: "aye",
              proposal: { id: "owned", settings: { target: "configured" } },
            },
          ],
        },
      ],
    },
    ".",
  )
}
function liveSettings(targetGenesis?: SubmissionEvidence["genesis"]) {
  const config = settings(targetGenesis)
  config.dryRun = false
  const target = config.chains[1]?.governance
  if (!target) throw new Error("Missing target")
  target.proxyFor = "member"
  target.signer = { secretEnv: "UNUSED" }
  return { config, target }
}
test("only the current rule, session, revision and receipt can authorize a dry-run decision", () => {
  const { result, oldResult, ready, correction, replacement, heartbeat } =
    fixture
  const config = settings()
  const core = openCoreDatabase(":memory:")
  const session = new MonitorReadiness(result.genesis, 1000, 1000, () => 0)
  const list = () => core.db.select().from(actions).all()
  try {
    handleResult(core, config, oldResult)
    handleResult(core, config, result)
    expect(list()).toHaveLength(1)
    const [plan] = list()
    if (!plan) throw new Error("Expected pending Pause")
    expect(plan).toMatchObject({
      status: "pending",
      evidence: result.id,
      destination: otherGenesis,
      intent: {
        action: {
          proposal: { id: "owned", settings: { target: "configured" } },
        },
      },
    })
    const claim = {
      actionId: plan.id,
      evidence: result.id,
      revision: result.revision,
    }
    const allowed = (now = result.observedAt) =>
      eligiblePause(core, config, session, claim, now)
    session.observe(result)
    expect(allowed()).toBeUndefined()
    session.observe(ready)
    expect(allowed()).toBeDefined()
    expect(
      eligiblePause(
        core,
        config,
        session,
        { ...claim, evidence: oldResult.id },
        result.observedAt,
      ),
    ).toBeUndefined()
    expect(
      eligiblePause(
        core,
        config,
        session,
        { ...claim, revision: "old" },
        result.observedAt,
      ),
    ).toBeUndefined()
    expect(allowed(result.observedAt - 1)).toBeUndefined()
    session.observe(heartbeat)
    expect(allowed(result.observedAt + 26)).toBeUndefined()
    const target = config.chains[1]?.governance
    if (!target) throw new Error("Missing target")
    target.allowVote = false
    expect(allowed()).toBeUndefined()
    target.allowVote = true
    const claims = readyPauseClaims(
      core,
      config,
      session,
      result.sequence,
      result.observedAt,
    )
    expect(claims).toEqual([{ claim, targetGenesis: otherGenesis }])
    for (const item of claims)
      recordPauseDecision(core, item.claim, "dry-run", null)
    expect(list()[0]?.status).toBe("dry-run")
    expect(
      core.native.query("SELECT count(*) AS n FROM attempts").get(),
    ).toEqual({ n: 0 })
    // Changing execution mode keeps the same action and refreshes its evidence.
    config.dryRun = false
    const newer = { ...result, id: "newer", sequence: 3 }
    handleResult(core, config, newer)
    expect(list()).toMatchObject([
      { id: plan.id, status: "dry-run", evidence: newer.id },
    ])
    const liveClaim = { ...claim, evidence: newer.id }
    expect(
      recordPauseDecision(core, liveClaim, "blocked", {
        reason: "unavailable",
      }),
    ).toBe(true)
    const latest = { ...newer, sequence: 4, id: "latest" }
    handleResult(core, config, latest)
    expect(list()[0]).toMatchObject({
      status: "pending",
      evidence: latest.id,
      governanceDecision: null,
    })
    expect(
      recordPauseDecision(core, liveClaim, "blocked", { reason: "stale" }),
    ).toBe(false)
    handleResult(core, config, {
      ...correction,
      sequence: 5,
      orphanedResultId: latest.id,
    })
    handleResult(core, config, { ...replacement, sequence: 5 })
    expect(list().map((p) => p.status)).toEqual(["superseded"])
  } finally {
    core.close()
  }
})
test("script, unsupported and migration-health observations cannot plan an accounting Pause", async () => {
  const { result } = fixture
  for (const kind of ["script", "unsupported", "migration-health"]) {
    const config = settings()
    const item = config.chains[0]?.monitor?.invariants[0]
    if (!item) throw new Error("Missing check")
    if (kind === "migration-health") item.category = "migration-health"
    const core = openCoreDatabase(":memory:")
    try {
      if (kind === "script") {
        const block = {
          ...result.block,
          parentHash: result.genesis,
          stateRoot: result.genesis,
        }
        recordScriptResult(
          core,
          result.genesis,
          result.checkId,
          result.revision,
          block,
          result.outcome,
          result.observedAt,
        )
        expect(
          await classifyScriptResults(
            core,
            config,
            {
              genesisHash: result.genesis,
              getBestHead: () => block,
              getFinalizedHead: () => block,
              headerAt: () => Promise.resolve(block),
            },
            AbortSignal.timeout(1000),
          ),
        ).toBe(true)
      } else {
        handleResult(
          core,
          config,
          kind === "unsupported"
            ? {
                ...result,
                outcome: { kind: "unsupported", reason: "Diagnostic" },
              }
            : result,
          result.observedAt,
        )
      }
      expect(core.db.select().from(actions).all()).toEqual([])
    } finally {
      core.close()
    }
  }
})

test("reopening releases unsigned reservations and preserves a possibly broadcast attempt until finalized settlement", () => {
  const directory = mkdtempSync(join(tmpdir(), "fellow-pause-"))
  const path = join(directory, "agent.sqlite")
  let core = openCoreDatabase(path)
  const { result, ready, replacement } = fixture
  const { config, target } = liveSettings()
  const session = new MonitorReadiness(result.genesis, 1000, 1000, () => 0)
  const now = result.observedAt
  const delegate = result.block.hash
  const signed: SubmissionEvidence = {
    genesis: otherGenesis,
    delegate,
    proxyFor: "member",
    nonce: 5,
    extrinsicHash: otherGenesis,
    runtime: otherGenesis,
    birth: 1,
    death: 15,
    finalizedBeforeBroadcast: { number: 3, hash: otherGenesis },
    operation: {
      kind: "submit",
      callHash: otherGenesis,
      length: 3,
      track: target.track,
      origin: "0xaa",
      enactment: { kind: "after", blocks: 2 },
    },
  }
  try {
    handleResult(core, config, result)
    session.observe(result)
    session.observe(ready)
    const action = core.db.select().from(actions).get()
    if (!action) throw new Error("Missing live plan")
    const claim = {
      actionId: action.id,
      evidence: result.id,
      revision: result.revision,
    }
    const reserve = (key = delegate) =>
      reserveGovernanceAttempt(
        core,
        config,
        session,
        claim,
        key,
        signed.operation,
        now,
      )
    expect(reserve()).toBeString()
    expect(reserve()).toBeNull()
    expect(reserve(otherGenesis)).toBeNull()
    core.close()
    core = openCoreDatabase(path)
    expect(discardUnsignedAttempts(core)).toBe(1)
    const unsigned = reserve()
    if (!unsigned) throw new Error("Expected a reusable signer")
    expect(
      persistSignedAttempt(
        core,
        config,
        session,
        unsigned,
        {
          ...signed,
          operation: {
            kind: "note-preimage",
            callHash: otherGenesis,
            length: 3,
          },
        },
        now,
      ),
    ).toBe(false)
    expect(cancelBeforeBroadcast(core, unsigned)).toBe(true)
    const id = reserve()
    if (!id) throw new Error("Missing reserved signer")
    expect(persistSignedAttempt(core, config, session, id, signed, now)).toBe(
      true,
    )
    expect(persistSignedAttempt(core, config, session, id, signed, now)).toBe(
      false,
    )
    core.close()
    core = openCoreDatabase(path)
    expect(discardUnsignedAttempts(core)).toBe(0)
    expect(() => selectPoll(core, action.id, 8)).toThrowErrorMatchingSnapshot()
    expect(outstandingSubmissions(core)).toMatchObject([
      { id, reservation: { evidence: result.id }, signed },
    ])
    settleGovernanceAttempt(core, id, {
      status: "unresolved",
      reason: "history",
    })
    expect(reserve(otherGenesis)).toBeNull()
    handleResult(core, config, replacement)
    settleGovernanceAttempt(core, id, {
      status: "confirmed",
      block: { number: 8, hash: otherGenesis },
      index: 1,
      referendum: 7,
    })
    expect(outstandingSubmissions(core)).toHaveLength(0)
    expect(core.db.select().from(actions).get()).toMatchObject({
      status: "superseded",
      referendumIndex: 7,
    })
    expect(() => selectPoll(core, action.id, 8)).toThrowErrorMatchingSnapshot()
  } finally {
    core.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test("restart settles a signed attempt from the configured RPC after the signer and rule are removed", async () => {
  const node = new RpcFixture()
  node.finalized = node.block(2, node.base)
  const server = loopback(node)
  const directory = mkdtempSync(join(tmpdir(), "fellow-history-"))
  const path = join(directory, "agent.sqlite")
  let core = openCoreDatabase(path)
  const { result, ready } = fixture
  const { config } = liveSettings(node.base.hash)
  const session = new MonitorReadiness(result.genesis, 1000, 1000, () => 0)
  const operation = {
    kind: "note-preimage",
    callHash: otherGenesis,
    length: 3,
  } as const
  const signal = AbortSignal.timeout(4000)
  try {
    handleResult(core, config, result)
    session.observe(result)
    session.observe(ready)
    const action = core.db.select().from(actions).get()
    if (!action) throw new Error("Missing action")
    const claim = {
      actionId: action.id,
      evidence: result.id,
      revision: result.revision,
    }
    const delegate = result.block.hash
    const id = reserveGovernanceAttempt(
      core,
      config,
      session,
      claim,
      delegate,
      operation,
      result.observedAt,
    )
    if (!id) throw new Error("Missing reservation")
    const signed: SubmissionEvidence = {
      genesis: node.base.hash,
      delegate,
      proxyFor: "member",
      nonce: 0,
      extrinsicHash: otherGenesis,
      runtime: otherGenesis,
      birth: 1,
      death: 2,
      finalizedBeforeBroadcast: { hash: node.base.hash, number: 0 },
      operation,
    }
    expect(
      persistSignedAttempt(
        core,
        config,
        session,
        id,
        signed,
        result.observedAt,
      ),
    ).toBe(true)
    core.close()
    core = openCoreDatabase(path)
    const readOnly = validateConfig(
      {
        dryRun: true,
        chains: [
          {
            genesis: node.base.hash,
            label: "History",
            rpc: `ws://127.0.0.1:${server.port}`,
            retry: { initialDelayMs: 10 },
          },
        ],
      },
      ".",
    )
    await new GovernanceDispatcher(core, readOnly, []).run(signal)
    expect(
      core.native.query("SELECT status FROM attempts WHERE id=?").get(id),
    ).toEqual({ status: "expired" })
    expect(new Set(node.requests.map((request) => request.method))).toEqual(
      new Set([
        "chainSpec_v1_genesisHash",
        "chain_getFinalizedHead",
        "chain_getHeader",
        "chain_getBlockHash",
        "chain_getBlock",
      ]),
    )
  } finally {
    core.close()
    await server.stop(true)
    rmSync(directory, { recursive: true, force: true })
  }
})

test("selecting an existing referendum during preparation cancels obsolete proposal work", () => {
  const { result, ready } = fixture
  const { config } = liveSettings()
  const core = openCoreDatabase(":memory:")
  try {
    handleResult(core, config, result)
    const action = core.db.select().from(actions).get()
    if (!action) throw new Error("Missing plan")
    const claim = {
      actionId: action.id,
      evidence: result.id,
      revision: result.revision,
    }
    const session = new MonitorReadiness(result.genesis, 1000, 1000, () => 0)
    session.observe(result)
    session.observe(ready)
    const operation = {
      kind: "note-preimage",
      callHash: otherGenesis,
      length: 21,
    } as const
    const reserve = () =>
      reserveGovernanceAttempt(
        core,
        config,
        session,
        claim,
        otherGenesis,
        operation,
        result.observedAt,
      )
    const id = reserve()
    if (!id) throw new Error("Missing attempt")
    selectPoll(core, action.id, 7)
    expect(
      persistSignedAttempt(
        core,
        config,
        session,
        id,
        {
          genesis: otherGenesis,
          delegate: otherGenesis,
          proxyFor: "member",
          nonce: 1,
          runtime: otherGenesis,
          extrinsicHash: otherGenesis,
          birth: 1,
          death: 16,
          finalizedBeforeBroadcast: { number: 2, hash: otherGenesis },
          operation,
        },
        result.observedAt,
      ),
    ).toBe(false)
    expect(cancelBeforeBroadcast(core, id)).toBe(true)
    expect(reserve()).toBeNull()
    const vote = (index: number) =>
      reserveGovernanceAttempt(
        core,
        config,
        session,
        claim,
        otherGenesis,
        { kind: "vote", index, account: "member", vote: "aye" },
        result.observedAt,
      )
    expect(vote(8)).toBeNull()
    expect(vote(7)).toBeString()
  } finally {
    core.close()
  }
})

test.each([
  "before-sign",
  "expired",
  "during-sign",
  "target-changed",
  "lost-reply",
  "accepted",
] as const)(
  "the governance executor preserves the signing boundary for %s",
  async (scenario) => {
    const core = openCoreDatabase(":memory:")
    const { config } = liveSettings()
    config.freshnessMs = 10000
    const result = { ...fixture.result, observedAt: Date.now() }
    const session = new MonitorReadiness(result.genesis, 1000, 1000, () => 0)
    const operation = {
      kind: "note-preimage",
      callHash: otherGenesis,
      length: 4,
    } as const
    try {
      handleResult(core, config, result)
      session.observe(result)
      session.observe(fixture.ready)
      const action = core.db.select().from(actions).get()
      if (!action) throw new Error("Missing live action")
      let signed = false
      let called = false
      const client: SubmissionClient = {
        genesis: otherGenesis,
        async prepareCall(_request, target) {
          expect(target.proposal).toEqual({
            id: "owned",
            settings: { target: "configured" },
          })
          expect(
            core.native.query("SELECT status FROM attempts").get(),
          ).toEqual({ status: "preparing" })
          return {
            callData: "0x0102",
            extrinsicVersion: 4,
          }
        },
        signing: {
          delegate: result.block.hash,
          async prepare(call) {
            expect(call.callData).toBe("0x0102")
            if (scenario === "before-sign") session.observe(fixture.syncing)
            return {
              evidence: {
                nonce: 0,
                runtime: otherGenesis,
                birth: 1,
                death: scenario === "expired" ? 3 : 16,
                finalizedBeforeBroadcast: { hash: otherGenesis, number: 2 },
              },
              current: () => scenario !== "target-changed" || !signed,
              async sign() {
                signed = true
                if (scenario === "during-sign")
                  handleResult(core, config, fixture.replacement)
                return "0x01020304"
              },
            }
          },
          async broadcast(encoded) {
            expect(encoded).toBe("0x01020304")
            expect(outstandingSubmissions(core)).toMatchObject([
              {
                signed: {
                  operation,
                  delegate: result.block.hash,
                  genesis: otherGenesis,
                },
              },
            ])
            called = true
            if (scenario === "lost-reply") throw new Error("Disconnected")
          },
        },
      }
      const send = () =>
        submitGovernanceStep(
          core,
          config,
          session,
          {
            actionId: action.id,
            evidence: result.id,
            revision: result.revision,
          },
          { operation },
          client,
          { blockHash: otherGenesis, current: () => true },
          AbortSignal.timeout(1000),
        )
      if (scenario === "expired")
        await expect(send()).rejects.toThrowErrorMatchingSnapshot()
      else if (scenario === "lost-reply")
        await expect(send()).rejects.toThrowErrorMatchingSnapshot()
      else if (scenario === "accepted") expect(await send()).toBeString()
      else expect(await send()).toBeNull()
      expect(signed).toBe(scenario !== "before-sign" && scenario !== "expired")
      expect(called).toBe(scenario === "accepted" || scenario === "lost-reply")
      if (called) {
        expect(await send()).toBeNull()
        const [outstanding] = outstandingSubmissions(core)
        expect(outstanding).toBeDefined()
        if (outstanding && scenario === "accepted") {
          settleGovernanceAttempt(core, outstanding.id, {
            status: "failed",
            block: result.block,
            index: 1,
            dispatch: "proxy",
          })
          handleResult(core, config, {
            ...result,
            id: "next",
            sequence: result.sequence + 1,
          })
          expect(core.db.select().from(actions).all()).toMatchObject([
            {
              status: "failed",
              governanceDecision: {
                reason: "dispatch-failed",
                attemptId: outstanding.id,
              },
            },
          ])
          expect(await send()).toBeNull()
        }
      } else {
        expect(core.native.query("SELECT status FROM attempts").get()).toEqual({
          status: "cancelled",
        })
      }
    } finally {
      core.close()
    }
  },
)

test("the dispatcher pins the matching poll before voting and withholds stale preparations", async () => {
  const { config } = liveSettings()
  config.freshnessMs = 10_000
  const core = openCoreDatabase(":memory:")
  try {
    const result = { ...fixture.result, observedAt: Date.now() }
    const session = new MonitorReadiness(result.genesis, 10_000, 10_000)
    handleResult(core, config, result)
    session.observe(result)
    session.observe(fixture.ready)
    const [readyClaim] = readyPauseClaims(
      core,
      config,
      session,
      result.sequence,
    )
    if (!readyClaim) throw new Error("Missing live claim")
    const { claim } = readyClaim
    const proposal = {
      genesis: otherGenesis,
      track: 19,
      origin: "0xaa",
      call: "0x0102",
      enactment: { kind: "after", blocks: 1 },
    } as const
    let fresh = true
    const view: GovernanceView = {
      genesis: otherGenesis,
      blockHash: otherGenesis,
      async *pages() {
        yield {
          kind: "ongoing",
          rows: [
            {
              ...proposal,
              index: 7,
              call: { kind: "inline", bytes: proposal.call },
            },
          ],
        }
        yield { kind: "complete", blockHash: otherGenesis }
      },
      async poll(index, terms, account) {
        expect([index, terms, account]).toEqual([7, proposal, "member"])
        return {
          kind: "ongoing",
          votable: true,
          needsDecisionDeposit: true,
          vote: null,
        }
      },
      async preimage() {
        throw new Error("Unexpected preimage read")
      },
    }
    const target: VerifiedTarget = {
      genesis: otherGenesis,
      async inspect(plan) {
        expect(plan.action.proposal.id).toBe("owned")
        return {
          proposal,
          best: view,
          finalized: view,
          submission: "inline",
          current: () => fresh,
        }
      },
      async prepareCall({ operation }) {
        expect(operation).toEqual({
          kind: "vote",
          account: "member",
          index: 7,
          vote: "aye",
        })
        return { callData: "0x0102", extrinsicVersion: 4 }
      },
      signing: {
        delegate: result.block.hash,
        async prepare() {
          return {
            evidence: {
              nonce: 0,
              runtime: otherGenesis,
              birth: 1,
              death: 16,
              finalizedBeforeBroadcast: { hash: otherGenesis, number: 2 },
            },
            current: () => true,
            async sign() {
              fresh = false
              return "0x0102"
            },
          }
        },
        async broadcast() {
          throw new Error("Stale view sent to RPC")
        },
      },
    }
    const next = () =>
      advancePause(
        core,
        config,
        session,
        claim,
        target,
        AbortSignal.timeout(1000),
      )
    await next()
    expect(core.db.select().from(actions).get()?.referendumIndex).toBe(7)
    expect(
      core.native.query("SELECT count(*) AS n FROM attempts").get(),
    ).toEqual({ n: 0 })
    await next()
    expect(core.native.query("SELECT status FROM attempts").all()).toEqual([
      { status: "cancelled" },
    ])
    expect(outstandingSubmissions(core)).toEqual([])
  } finally {
    core.close()
  }
})

test("dry run exports each current unsigned step without using signing or broadcast", async () => {
  const config = settings()
  config.freshnessMs = 10_000
  const targetConfig = config.chains[1]?.governance
  if (!targetConfig) throw new Error("Missing target")
  targetConfig.proxyFor = "member"
  const core = openCoreDatabase(":memory:")
  const { result } = fixture
  const session = new MonitorReadiness(result.genesis, 10_000, 10_000)
  const signal = AbortSignal.timeout(4_000)
  const lines: string[] = []
  const proposal = {
    genesis: otherGenesis,
    track: 19,
    origin: "0xaa",
    call: "0x0102",
    enactment: { kind: "after", blocks: 1 },
  } as const
  let fresh = true
  let invalidatePreparation = true
  let poll = false
  const view: GovernanceView = {
    genesis: otherGenesis,
    blockHash: otherGenesis,
    async *pages() {
      if (poll)
        yield {
          kind: "ongoing",
          rows: [
            {
              ...proposal,
              index: 7,
              call: { kind: "inline", bytes: proposal.call },
            },
          ],
        }
      yield { kind: "complete", blockHash: otherGenesis }
    },
    async poll() {
      return {
        kind: "ongoing",
        votable: true,
        needsDecisionDeposit: false,
        vote: null,
      }
    },
    async preimage() {
      throw new Error("Unexpected preimage read")
    },
  }
  const target: VerifiedTarget = {
    genesis: otherGenesis,
    get signing(): never {
      throw new Error("Dry run accessed the signing adapter")
    },
    async inspect() {
      fresh = true
      return {
        proposal,
        best: view,
        finalized: view,
        submission: "inline",
        current: () => fresh,
      }
    },
    async prepareCall({ operation }, context, blockHash) {
      expect(context.proxyFor).toBe("member")
      expect(blockHash).toBe(view.blockHash)
      fresh = !invalidatePreparation
      return {
        callData: operation.kind === "submit" ? "0x0102" : "0x0304",
        extrinsicVersion: 4,
      }
    },
  }
  function observe(frame: typeof result) {
    handleResult(core, config, frame)
    session.observe(frame)
    session.observe({
      ...fixture.ready,
      kind: "health",
      state: {
        kind: "ready",
        block: frame.block,
        finalized: frame.block,
        sequence: frame.sequence,
      },
    })
    const [work] = readyPauseClaims(core, config, session, frame.sequence)
    if (!work) throw new Error("Missing ready dry-run claim")
    return work.claim
  }
  let claim = observe({ ...result, observedAt: Date.now() })
  const next = () =>
    advancePause(core, config, session, claim, target, signal, async (line) => {
      lines.push(line)
    })
  try {
    await next()
    expect(lines).toEqual([])
    invalidatePreparation = false
    await next()
    expect(lines).toHaveLength(1)
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({
      kind: "unsigned-governance-transaction",
      actionId: claim.actionId,
      evidence: result.id,
      targetGenesis: otherGenesis,
      targetBlock: otherGenesis,
      proxyFor: "member",
      operation: { kind: "submit", track: 19 },
      callData: "0x0102",
      unsignedExtrinsic: "0x0c040102",
    })
    expect(core.db.select().from(actions).get()).toMatchObject({
      status: "dry-run",
    })
    await next()
    claim = observe({
      ...result,
      id: "newer-violation",
      sequence: result.sequence + 1,
      observedAt: Date.now(),
    })
    await next()
    expect(lines).toHaveLength(1)
    poll = true
    await next()
    expect(core.native.query("SELECT id FROM attempts").all()).toEqual([])

    const operation = {
      kind: "vote",
      index: 7,
      account: "member",
      vote: "aye",
    } as const
    config.dryRun = false
    targetConfig.signer = { secretEnv: "UNUSED" }
    const attempt = reserveGovernanceAttempt(
      core,
      config,
      session,
      claim,
      otherGenesis,
      operation,
    )
    if (!attempt) throw new Error("Missing live attempt")
    expect(
      persistSignedAttempt(core, config, session, attempt, {
        operation,
        genesis: otherGenesis,
        delegate: otherGenesis,
        proxyFor: "member",
        nonce: 0,
        extrinsicHash: otherGenesis,
        runtime: otherGenesis,
        birth: 1,
        death: 10,
        finalizedBeforeBroadcast: { hash: otherGenesis, number: 2 },
      }),
    ).toBe(true)
    config.dryRun = true
    delete targetConfig.signer
    claim = observe({
      ...result,
      id: "violation-after-mode-change",
      sequence: result.sequence + 2,
      observedAt: Date.now(),
    })
    await next()
    expect(lines).toHaveLength(1)
    settleGovernanceAttempt(core, attempt, { status: "expired" })

    await next()
    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[1] ?? "")).toMatchObject({
      operation: { kind: "vote", index: 7, vote: "aye" },
      callData: "0x0304",
      unsignedExtrinsic: "0x0c040304",
    })
    expect(core.native.query("SELECT id, status FROM attempts").all()).toEqual([
      { id: attempt, status: "expired" },
    ])
  } finally {
    core.close()
  }
})
