import { expect, test } from "bun:test"
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openStateSource } from "../../src/chain/client.ts"
import { StorageCodecs } from "../../src/chain/codecs.ts"
import { fromHex } from "../../src/chain/rpc.ts"
import type { PinnedBlock } from "../../src/chain/source.ts"
import { monitorConfig, validateConfig } from "../../src/config.ts"
import { loadInvariants } from "../../src/invariants/definition.ts"
import { InvariantRunner } from "../../src/invariants/runner.ts"
import { reconcileSnapshot, snapshotState } from "../../src/monitor/snapshot.ts"
import { StateStore } from "../../src/monitor/state-store.ts"
import { WatchCoverage } from "../../src/monitor/watch-coverage.ts"
import { preflightRuntime } from "../../src/operator/runtime-preflight.ts"
import { InvariantRegistry } from "../../src/runtime/registry.ts"
import { RpcFixture } from "../chain/rpc-fixture.ts"
import { loopback, root } from "../fixtures/service-rpc.ts"

test("preflight discards a streamed snapshot if verification fails after the first batch", async () => {
  const node = new RpcFixture()
  const watch = { keys: [], mainTriePrefixes: ["0xa0"] } as const
  const row = { key: "0xa001", childTrie: null, value: null } as const
  const pin: PinnedBlock = {
    block: node.base,
    signal: AbortSignal.timeout(5000),
    runtime: async () => {
      throw new Error("Not used by snapshot assembly")
    },
    executionRuntime: async () => null,
    async *snapshot() {
      yield { kind: "rows", rows: [row] }
      yield { kind: "rows", rows: [{ ...row, value: new Uint8Array([1]) }] }
      yield { kind: "complete", blockHash: node.base.hash, covered: watch }
    },
  }
  await expect(
    snapshotState(pin, watch),
  ).rejects.toThrowErrorMatchingInlineSnapshot(`"Duplicate snapshot address"`)
  await expect(
    snapshotState(
      {
        ...pin,
        async *snapshot() {
          yield { kind: "rows", rows: [row] }
        },
      },
      watch,
    ),
  ).rejects.toThrowErrorMatchingInlineSnapshot(
    `"Snapshot ended before completion"`,
  )
})

test("runtime preflight evaluates a pinned upgrade and leaves the service database untouched", async () => {
  const node = new RpcFixture()
  const server = loopback(node)
  const directory = await mkdtemp(join(tmpdir(), "fellow-runtime-preflight-"))
  try {
    const genesis = node.base.hash
    const key = new StorageCodecs()
      .get(
        { metadata: fromHex(node.base.metadata), metadataHash: genesis },
        "Fixture",
        "Items",
      )
      .key(4)
    node.base.tries.get(null)?.set(key, "0x0700")
    const candidate = node.block(2, node.base, { [key]: "0x0900" }, {}, 2)
    candidate.version = node.base.version
    candidate.metadata = node.base.metadata
    const migrating = node.block(3, candidate, {
      [key]: "0x0900",
      "0xf0": "0x01",
    })
    const missing = node.block(4, migrating)
    const module = join(directory, "invariants.ts")
    const fixture = new URL("../fixtures/layout-invariant.ts", import.meta.url)
      .href
    await writeFile(
      module,
      `import checks from ${JSON.stringify(fixture)}
export default { layoutFixture: { ...checks.layoutFixture, needsExecutionRuntime: true } }
`,
    )
    const input = {
      dataDirectory: join(directory, "data"),
      chains: [
        {
          genesis,
          label: "Fixture",
          rpc: `ws://127.0.0.1:${server.port}`,
          monitor: {
            invariants: [{ module, checks: [{ id: "layout-fixture" }] }],
          },
        },
      ],
    }
    const configPath = join(directory, "config.ts")
    await writeFile(configPath, `export default ${JSON.stringify(input)}`)
    const config = validateConfig(input, directory)
    const signal = AbortSignal.timeout(5000)
    const read = (block: typeof candidate) =>
      preflightRuntime(config, genesis, block.hash, signal)
    const before = await read(node.base)
    const upgraded = await read(candidate)
    expect(upgraded.installed.codeHash).not.toBe(before.installed.codeHash)
    expect(upgraded.installed.metadataHash).toBe(before.installed.metadataHash)
    expect(upgraded.execution).toEqual(before.installed)
    expect(upgraded.checks).toEqual([
      {
        checkId: "layout-fixture",
        revision: "1",
        branch: "Items",
        outcome: { kind: "runnable", status: "ok", details: { value: "9" } },
      },
    ])

    const chain = config.chains[0]
    if (!chain) throw new Error("Missing fixture configuration")
    const source = await openStateSource(
      { expectedGenesisHash: genesis, provider: node.provider },
      signal,
    )
    const registry = new InvariantRegistry(
      await loadInvariants(monitorConfig(config, chain)),
    )
    const raw = new StateStore()
    const runner = new InvariantRunner(raw, registry)
    try {
      node.announce(candidate)
      node.announce(migrating)
      node.select(migrating)
      for await (const event of source.heads(signal)) {
        if (event.kind === "best" && event.block.hash === migrating.hash) break
      }
      const [monitor] = await source.withBlock(
        migrating.hash,
        signal,
        async (pin) => {
          const prepared = await registry.prepareAt(genesis, pin)
          const changes = await reconcileSnapshot(
            pin,
            new WatchCoverage(prepared.watch),
            raw,
          )
          return runner.settle(
            prepared,
            { blockHash: pin.block.hash, covered: prepared.watch },
            changes,
            {
              blockNumber: pin.block.number,
              observedAt: 0,
              continuous: false,
              previous: new Map(),
            },
          ).results
        },
      )
      if (monitor?.outcome.kind !== "deferred")
        throw new Error("Expected the monitor to defer the migration fixture")
      expect((await read(migrating)).checks[0]?.outcome).toEqual(
        monitor.outcome,
      )
    } finally {
      runner.dispose()
      source.close()
    }

    const cli = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "scripts/runtime-preflight.ts",
        "--config",
        configPath,
        "--genesis",
        genesis,
        "--block",
        missing.hash,
      ],
      {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const [exit, stdout, stderr] = await Promise.all([
      cli.exited,
      cli.stdout.text(),
      cli.stderr.text(),
    ])
    expect(exit, stderr).toBe(2)
    expect(JSON.parse(stdout).checks[0].outcome).toEqual({
      kind: "execution-error",
      message: "Invariant execution failed",
    })
    node.hiddenBlocks.add(migrating.hash)
    await expect(read(missing)).rejects.toThrowErrorMatchingInlineSnapshot(
      `"Execution runtime is unavailable at the parent block"`,
    )
    expect((await readdir(directory)).sort()).toEqual([
      "config.ts",
      "invariants.ts",
    ])
  } finally {
    await server.stop(true)
    await rm(directory, { recursive: true, force: true })
  }
})
