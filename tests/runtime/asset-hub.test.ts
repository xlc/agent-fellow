import { expect, test } from "bun:test"
import { getDynamicBuilder, getLookupFn } from "@polkadot-api/metadata-builders"
import {
  AccountId,
  decAnyMetadata,
  unifyMetadata,
} from "@polkadot-api/substrate-bindings"
import {
  evaluateIssuance,
  totalIssuance,
} from "../../checks/shared/total-issuance.ts"
import { StorageCodecs } from "../../src/chain/codecs.ts"
import { assetHubGenesis } from "../../src/chain/polkadot-genesis.ts"
import { fromHex, toHex } from "../../src/chain/rpc.ts"
import type { StorageChange, WatchPlan } from "../../src/chain/source.ts"
import { loadConfig, monitorConfig } from "../../src/config.ts"
import { PROTOCOL_VERSION } from "../../src/core/protocol.ts"
import { handleResult } from "../../src/core/rules.ts"
import { openCoreDatabase } from "../../src/db/core-repository.ts"
import { actions } from "../../src/db/core-schema.ts"
import {
  loadInvariants,
  type RuntimeContext,
} from "../../src/invariants/definition.ts"
import { assertionOutcome } from "../../src/invariants/expect.ts"
import { InvariantRunner } from "../../src/invariants/runner.ts"
import { StateStore } from "../../src/monitor/state-store.ts"
import { InvariantRegistry } from "../../src/runtime/registry.ts"
import type { Hex, JsonValue } from "../../src/types.ts"
import { chopsticksStorage } from "../chain/chopsticks-fork.ts"
import {
  assetHubBlock,
  assetHubMigrationKeys,
  assetHubRuntime,
} from "../fixtures/asset-hub.ts"

test("issuance accepts the configured absolute tolerance, including zero", () => {
  const tolerance = 4_000_000_000n
  const accounted = 2n * tolerance
  const statusFor = (difference: bigint, limit = tolerance) =>
    assertionOutcome(
      totalIssuance.level,
      evaluateIssuance(accounted + difference, accounted, limit),
    ).status

  expect(statusFor(-tolerance)).toBe("ok")
  expect(statusFor(tolerance)).toBe("ok")
  expect(statusFor(-tolerance - 1n)).toBe("error")
  expect(statusFor(tolerance + 1n)).toBe("error")
  expect(statusFor(0n, 0n)).toBe("ok")
  expect(statusFor(1n, 0n)).toBe("error")
})

test("issuance resumes after upgrade hooks and retains unresolved migration evidence", async () => {
  const fork = chopsticksStorage()
  try {
    await checkAssetHubMigration(fork)
  } finally {
    await fork.close()
  }
}, 45_000)

async function checkAssetHubMigration(
  fork: ReturnType<typeof chopsticksStorage>,
) {
  const config = await loadConfig(
    new URL("../../config.example.ts", import.meta.url).pathname,
  )
  const chain = config.chains.find(({ genesis }) => genesis === assetHubGenesis)
  if (!chain) throw new Error("Missing fixture chain")
  const invariants = await loadInvariants(monitorConfig(config, chain))
  const runtime = await assetHubRuntime(fork)
  const { installed } = runtime
  const builder = getDynamicBuilder(
    getLookupFn(unifyMetadata(decAnyMetadata(installed.metadata))),
  )
  const codecs = new StorageCodecs()
  const account = codecs.get(installed, "System", "Account")
  const issuance = codecs.get(installed, "Balances", "TotalIssuance").key()
  const upgrade = codecs.get(installed, "System", "LastRuntimeUpgrade").key()
  const cursor = codecs.get(installed, "MultiBlockMigrations", "Cursor").key()
  const encode = (pallet: string, name: string, value: unknown) =>
    builder.buildStorage(pallet, name).value.enc(value)
  const raw = (key: Hex, value: Uint8Array | null): StorageChange => ({
    key,
    childTrie: null,
    value,
  })
  const amount = 2n ** 70n
  const tolerance = 6_000_000_000_000n
  const balance = (free: bigint, reserved: bigint) =>
    encode("System", "Account", {
      nonce: 0,
      consumers: 1,
      providers: 1,
      sufficients: 0,
      data: { free, reserved, frozen: free, flags: 0n },
    })
  const marker = (version: number) =>
    raw(
      upgrade,
      encode("System", "LastRuntimeUpgrade", {
        spec_name: "statemint",
        spec_version: version,
      }),
    )
  const runner = new InvariantRunner(
    new StateStore(),
    new InvariantRegistry(invariants),
  )
  let previous = new Map<string, JsonValue>()
  let watch: WatchPlan = { keys: [], mainTriePrefixes: [] }
  let height: number = assetHubBlock.number
  let blockHash: Hex = assetHubBlock.hash
  const core = openCoreDatabase(":memory:")
  async function run(
    rows: StorageChange[],
    ctx: RuntimeContext = runtime,
    blocksSinceLast = 1,
  ) {
    height += blocksSinceLast
    const parent = blockHash
    blockHash = `0x${height.toString(16).padStart(64, "0")}`
    await fork.overlay(
      blockHash,
      rows.map(({ key, value }) => [key, value === null ? null : toHex(value)]),
      parent,
    )
    const target = {
      ...ctx,
      installed: { ...ctx.installed, blockHash },
      execution: ctx.execution && { ...ctx.execution, blockHash: parent },
    }
    const prepared = runner.registry.prepare(target, watch)
    watch = prepared.watch
    const output = runner.settle(
      prepared,
      { blockHash: target.installed.blockHash, covered: watch },
      rows,
      {
        blockNumber: height,
        observedAt: height * 6000,
        previous,
        continuous: blocksSinceLast === 1,
      },
    )
    previous = output.observations
    for (const result of output.results) {
      handleResult(core, config, {
        ...result,
        kind: "result",
        version: PROTOCOL_VERSION,
        genesis: target.genesis,
        block: { hash: target.installed.blockHash, number: height },
        sequence: height,
        id: `${height}-${result.checkId}`,
      })
    }
    const byCheck = new Map(
      output.results.map(({ checkId, outcome }) => [checkId, outcome]),
    )
    return [
      byCheck.get("total-issuance"),
      byCheck.get("migration-health"),
      byCheck.get("migration-progress"),
    ]
  }
  try {
    expect(assetHubMigrationKeys).toEqual([upgrade, cursor])
    const controlValues = await fork.values(blockHash, assetHubMigrationKeys)
    const controls = assetHubMigrationKeys.map((key, index) => {
      const value = controlValues[index]
      if (value === undefined)
        throw new Error(`Missing pinned storage for ${key}`)
      return raw(key, value === null ? null : fromHex(value))
    })
    const k1 = account.key(AccountId().dec(new Uint8Array(32).fill(1)))
    const k2 = account.key(AccountId().dec(new Uint8Array(32).fill(2)))
    const initial = await run([
      ...controls,
      raw(k1, balance(amount, 3n)),
      raw(k2, balance(7n, 2n)),
      raw(issuance, encode("Balances", "TotalIssuance", amount + 10n)),
    ])
    expect(initial[0]).toEqual({ kind: "evaluated", status: "ok" })
    expect(initial[1]).toMatchObject({ kind: "evaluated", status: "ok" })
    const violation = await run([
      raw(
        issuance,
        encode("Balances", "TotalIssuance", amount + 13n + tolerance),
      ),
    ])
    const violationHeight = height
    expect(violation[0]).toMatchSnapshot("issuance outside tolerance")
    const next: RuntimeContext = {
      ...runtime,
      installed: {
        ...installed,
        specVersion: installed.specVersion + 1,
        codeHash: assetHubGenesis,
      },
      execution: installed,
    }
    const k3 = account.key(AccountId().dec(new Uint8Array(32).fill(3)))
    const installing = await run(
      [raw(k2, null), raw(k1, Uint8Array.of(0)), raw(k3, balance(2n, amount))],
      next,
    )
    expect(installing[0]).toMatchObject({
      kind: "deferred",
      migrationId: "runtime-upgrade",
    })
    expect(installing[1]).toMatchObject({ kind: "evaluated", status: "ok" })
    const applied = { ...next, execution: next.installed }
    const reported = amount + 14n + tolerance
    const resumed = await run(
      [
        marker(next.installed.specVersion),
        raw(k1, balance(10n, 1n)),
        raw(issuance, encode("Balances", "TotalIssuance", reported)),
      ],
      applied,
    )
    expect(resumed[1]).toMatchObject({ kind: "evaluated", status: "ok" })
    const accountRows = await fork.readSmallPrefix(blockHash, account.prefix())
    const accountCodec = builder.buildStorage("System", "Account").value
    const fullTotal = accountRows.reduce((sum, { value }) => {
      const { data } = accountCodec.dec(fromHex(value))
      return sum + data.free + data.reserved
    }, 0n)
    expect(resumed[0]).toMatchObject({
      kind: "evaluated",
      status: "error",
      details: {
        reportedPlancks: String(reported),
        accountedPlancks: String(fullTotal),
        signedDifferencePlancks: String(reported - fullTotal),
        tolerancePlancks: String(tolerance),
      },
    })
    expect((await run([], applied, 4))[0]).toEqual(resumed[0])
    const pass = await run(
      [raw(issuance, encode("Balances", "TotalIssuance", fullTotal))],
      applied,
    )
    expect(pass[0]).toEqual({ kind: "evaluated", status: "ok" })
    const stuck = await run([raw(cursor, Uint8Array.of(1))], applied)
    const stuckHeight = height
    expect(stuck[0]).toMatchObject({ kind: "deferred" })
    expect(stuck[1]).toMatchObject({ kind: "evaluated", status: "error" })
    expect(stuck[2]).toMatchObject({ kind: "evaluated", status: "ok" })
    for (const result of [
      await run([raw(cursor, null)], applied),
      await run([], applied),
    ]) {
      expect(result.map((o) => o?.kind)).toEqual([
        "unsupported",
        "unsupported",
        "unsupported",
      ])
    }
    expect(
      core.db
        .select({
          kind: actions.kind,
          rule: actions.ruleId,
          evidence: actions.evidence,
        })
        .from(actions)
        .all(),
    ).toEqual([
      {
        kind: "notify",
        rule: "issuance-violation",
        evidence: `${violationHeight}-total-issuance`,
      },
      {
        kind: "notify",
        rule: "migration-stuck",
        evidence: `${stuckHeight}-migration-health`,
      },
    ])
  } finally {
    core.close()
    runner.dispose()
  }
}
