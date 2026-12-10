import { expect, test } from "bun:test"
import { validateConfig } from "../../src/config.ts"
import {
  eligiblePause,
  recordDryRunDecisions,
} from "../../src/core/pause-plans.ts"
import { MonitorReadiness } from "../../src/core/protocol.ts"
import { handleResult } from "../../src/core/rules.ts"
import { openCoreDatabase } from "../../src/db/core-repository.ts"
import { actions } from "../../src/db/core-schema.ts"
import {
  monitorReplayFixture,
  otherGenesis,
} from "../fixtures/monitor-replay.ts"

const fixture = monitorReplayFixture()
function settings() {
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
                id: result.checkId,
                category: "accounting",
                module: "check.ts",
              },
            ],
          },
        },
        {
          genesis: otherGenesis,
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
              targetGenesis: otherGenesis,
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
    recordDryRunDecisions(
      core,
      config,
      session,
      result.sequence,
      result.observedAt,
    )
    expect(list()[0]?.status).toBe("dry-run")
    expect(
      core.native.query("SELECT count(*) AS n FROM attempts").get(),
    ).toEqual({ n: 0 })
    // A later live decision cannot consume the prior simulation.
    config.dryRun = false
    const newer = { ...result, id: "newer", sequence: 3 }
    handleResult(core, config, newer)
    expect(list().map((p) => p.status)).toEqual(["dry-run", "pending"])
    handleResult(core, config, {
      ...correction,
      sequence: 4,
      orphanedResultId: newer.id,
    })
    handleResult(core, config, { ...replacement, sequence: 4 })
    expect(list().map((p) => p.status)).toEqual(["dry-run", "superseded"])
  } finally {
    core.close()
  }
})
test("script, unsupported and migration-health observations cannot plan an accounting Pause", () => {
  const { result } = fixture
  for (const kind of ["script", "unsupported", "migration-health"]) {
    const config = settings()
    const item = config.chains[0]?.monitor?.invariants[0]
    if (!item) throw new Error("Missing check")
    if (kind === "migration-health") item.category = "migration-health"
    const core = openCoreDatabase(":memory:")
    try {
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
        kind === "script" ? "pending" : null,
      )
      expect(core.db.select().from(actions).all()).toEqual([])
    } finally {
      core.close()
    }
  }
})
