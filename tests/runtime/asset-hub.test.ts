import { expect, test } from "bun:test"
import { getDynamicBuilder, getLookupFn } from "@polkadot-api/metadata-builders"
import {
  AccountId,
  Blake2256,
  decAnyMetadata,
  unifyMetadata,
} from "@polkadot-api/substrate-bindings"
import {
  evaluateIssuance,
  totalIssuance,
} from "../../checks/total-issuance/index.ts"
import { StorageCodecs } from "../../src/chain/codecs.ts"
import { assetHubGenesis } from "../../src/chain/polkadot-genesis.ts"
import { toHex } from "../../src/chain/rpc.ts"
import type { StorageChange, WatchPlan } from "../../src/chain/source.ts"
import { loadConfig, monitorConfig } from "../../src/config.ts"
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

test("issuance requires an absolute difference below 1,000 DOT", () => {
  const threshold = 10_000_000_000_000n
  const accounted = 2n * threshold
  const statusFor = (difference: bigint) =>
    assertionOutcome(
      totalIssuance,
      evaluateIssuance(accounted + difference, accounted),
    ).condition

  expect(statusFor(1n - threshold)).toBeUndefined()
  expect(statusFor(threshold - 1n)).toBeUndefined()
  expect(statusFor(-threshold)).toBe("issuance-shortfall")
  expect(statusFor(threshold)).toBe("issuance-excess")
})

test("issuance resumes after upgrade hooks and retains unresolved migration evidence", async () => {
  const config = await loadConfig(
    new URL("../../config.example.ts", import.meta.url).pathname,
  )
  const chain = config.chains[0]
  if (!chain) throw new Error("Missing fixture chain")
  const invariants = await loadInvariants(monitorConfig(config, chain))
  // Four entries and their transitive SCALE types from finalized Asset Hub block 24,216,168.
  const metadata = new Uint8Array(
    await Bun.file(
      new URL("../fixtures/runtime/asset-hub-storage.scale", import.meta.url),
    ).arrayBuffer(),
  )
  const builder = getDynamicBuilder(
    getLookupFn(unifyMetadata(decAnyMetadata(metadata))),
  )
  const codeHash =
    "0x5b3096591215e8965fcd3a1b20ebe4d982443dcc6262021bd597cdd84d4bd136"
  const installed = {
    blockHash: assetHubGenesis,
    codeHash,
    specName: "statemint",
    specVersion: 2007000,
    metadataHash: toHex(Blake2256(metadata)),
    metadata,
  } as const
  const runtime: RuntimeContext = {
    genesis: chain.genesis,
    installed,
    execution: null,
  }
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
  const tolerance = 10_000_000_000_000n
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
  let height = 0
  const core = openCoreDatabase(":memory:")
  const snapshot = new Map<Hex, Uint8Array>()
  function run(rows: StorageChange[], ctx = runtime, blocksSinceLast = 1) {
    height += blocksSinceLast
    for (const { key, value } of rows) {
      if (value === null) snapshot.delete(key)
      else snapshot.set(key, value)
    }
    const target = {
      ...ctx,
      installed: {
        ...ctx.installed,
        blockHash: `0x${height.toString(16).padStart(64, "0")}` as Hex,
      },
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
    previous = new Map(
      output.observations.map((item) => [item.id, item.observation.state]),
    )
    for (const result of output.results) {
      handleResult(core, config, {
        ...result,
        kind: "result",
        version: 1,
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
    const k1 = account.key(AccountId().dec(new Uint8Array(32).fill(1)))
    const k2 = account.key(AccountId().dec(new Uint8Array(32).fill(2)))
    const initial = run([
      marker(2007000),
      raw(k1, balance(amount, 3n)),
      raw(k2, balance(7n, 2n)),
      raw(issuance, encode("Balances", "TotalIssuance", amount + 10n)),
    ])
    expect(initial[0]).toEqual({ kind: "evaluated", status: "ok" })
    expect(initial[1]).toMatchObject({ kind: "evaluated", status: "ok" })
    const violation = run([
      raw(
        issuance,
        encode("Balances", "TotalIssuance", amount + 12n + tolerance),
      ),
    ])
    const violationHeight = height
    expect(violation[0]).toMatchSnapshot("issuance outside tolerance")
    const next: RuntimeContext = {
      ...runtime,
      installed: {
        ...installed,
        specVersion: 2007001,
        codeHash: assetHubGenesis,
      },
      execution: installed,
    }
    const k3 = account.key(AccountId().dec(new Uint8Array(32).fill(3)))
    const installing = run(
      [raw(k2, null), raw(k1, Uint8Array.of(0)), raw(k3, balance(2n, amount))],
      next,
    )
    expect(installing[0]).toMatchObject({
      kind: "deferred",
      migrationId: "runtime-upgrade",
    })
    expect(installing[1]).toMatchObject({ kind: "evaluated", status: "ok" })
    const applied = { ...next, execution: next.installed }
    const reported = amount + 13n + tolerance
    const resumed = run(
      [
        marker(2007001),
        raw(k1, balance(10n, 1n)),
        raw(issuance, encode("Balances", "TotalIssuance", reported)),
      ],
      applied,
    )
    expect(resumed[1]).toMatchObject({ kind: "evaluated", status: "ok" })
    const accountRows = [...snapshot].filter(([key]) =>
      key.startsWith(account.prefix()),
    )
    const accountCodec = builder.buildStorage("System", "Account").value
    const fullTotal = accountRows.reduce((sum, [, value]) => {
      const { data } = accountCodec.dec(value)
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
    expect(run([], applied, 4)[0]).toEqual(resumed[0])
    const pass = run(
      [raw(issuance, encode("Balances", "TotalIssuance", fullTotal))],
      applied,
    )
    expect(pass[0]).toEqual({ kind: "evaluated", status: "ok" })
    const stuck = run([raw(cursor, Uint8Array.of(1))], applied)
    const stuckHeight = height
    expect(stuck[0]).toMatchObject({ kind: "deferred" })
    expect(stuck[1]).toMatchObject({ kind: "evaluated", status: "error" })
    expect(stuck[2]).toMatchObject({ kind: "evaluated", status: "ok" })
    for (const result of [
      run([raw(cursor, null)], applied),
      run([], applied),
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
})
