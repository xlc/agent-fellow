import { Database } from "bun:sqlite"
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type FixtureBlock, RpcFixture } from "../tests/chain/rpc-fixture.ts"
import {
  launchCli,
  loopback,
  readLog,
  root,
  waitForCli,
} from "../tests/fixtures/service-rpc.ts"

const count = Number(process.argv[2] ?? 12)
assert(
  Number.isSafeInteger(count) && count >= 1 && count <= 100,
  "Use 1–100 fork pairs",
)
const node = new RpcFixture()
const server = loopback(node)
const dir = await mkdtemp(join(tmpdir(), "fellow-delivery-"))
const notifier = join(dir, "notify.ts")
await Bun.write(
  notifier,
  'const {deliveryId}=await Bun.stdin.json(); console.log(JSON.stringify({status:"delivered",receipt:{messageId:deliveryId}}))',
)
const configPath = join(dir, "config.ts")
await Bun.write(
  configPath,
  "export default " +
    JSON.stringify({
      dataDirectory: dir,
      chains: [
        {
          genesis: node.base.hash,
          label: "Synthetic fork",
          rpc: `ws://127.0.0.1:${server.port}`,
          monitor: {
            trustStorageFeed: true,
            invariants: [
              {
                id: "fixture-accounting",
                module: join(root, "tests/fixtures/accounting-invariant.ts"),
              },
            ],
          },
        },
      ],
      notifications: [
        {
          id: "bench",
          destination: "loopback",
          command: { runtime: "bun", entry: notifier },
        },
      ],
      rules: [
        {
          id: "alert",
          sourceGenesis: node.base.hash,
          checkId: "fixture-accounting",
          status: "error",
          actions: [{ kind: "notify", notificationId: "bench" }],
        },
      ],
    }),
)
const log = Bun.file(join(dir, "service.log"))
const service = launchCli(configPath, log, 120000)
const until = waitForCli(() => service, log)
let core: Database | undefined
function summary(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b)
  return {
    samples: values.length,
    meanMs: values.reduce((a, b) => a + b, 0) / values.length,
    p50Ms: sorted[Math.ceil(values.length * 0.5) - 1],
    p95Ms: sorted[Math.ceil(values.length * 0.95) - 1],
    maxMs: sorted.at(-1),
  }
}
try {
  await until("initial readiness", async () =>
    (await readLog(log)).some((row) => row.msg === "Chain session ready"),
  )
  core = new Database(join(dir, "agent.sqlite"), { readonly: true })
  const receipt = core.query<
    { finished: number; observed: number; id: string; original: string | null },
    [string, string]
  >(`SELECT
  t.finished_at AS finished,o.observed_at AS observed,
  json_extract(t.request,'$.deliveryId') AS id,json_extract(t.request,'$.notice.originalDeliveryId') AS original
  FROM attempts t JOIN observations o ON o.genesis=json_extract(t.request,'$.genesis')
  AND o.block_hash=?1 AND json_extract(o.payload,'$.kind')='result'
  WHERE t.status='delivered' AND json_extract(t.request,'$.notice.kind')=?2
  AND COALESCE(json_extract(t.request,'$.notice.replacement.hash'),json_extract(t.request,'$.notice.block.hash'))=?1`)
  const alertMs: number[] = [],
    correctionMs: number[] = []
  let parent = node.base
  const begin = Date.now()
  async function measure(
    block: FixtureBlock,
    kind: "alert" | "correction",
    values: number[],
  ) {
    node.announce(block)
    if (kind === "alert")
      node.writes(block, [
        ["0xaa01", "0xff"],
        ["0xaa02", "0x02"],
      ])
    node.select(block)
    await until(kind, () => !!receipt.get(block.hash, kind))
    const delivered = receipt.get(block.hash, kind)
    assert(delivered && delivered.finished >= delivered.observed)
    values.push(delivered.finished - delivered.observed)
    return delivered
  }
  for (let i = 0; i < count; i++) {
    const left = node.block(2 + i * 2, parent, {
      "0xaa01": "0xff",
      "0xaa02": "0x02",
    })
    const right = node.block(3 + i * 2, parent)
    const alert = await measure(left, "alert", alertMs)
    const correction = await measure(right, "correction", correctionMs)
    assert.equal(correction.original, alert.id)
    assert.equal(node.finalized.hash, parent.hash)
    node.finalize(right, [left])
    parent = right
  }
  const failures = core
    .query<{ n: number }, []>(
      "SELECT COUNT(*) AS n FROM attempts WHERE status!='delivered'",
    )
    .get()?.n
  assert.equal(failures, 0)
  console.log(
    JSON.stringify({
      transport: "local Bun notifier",
      genesis: node.base.hash,
      bun: Bun.version,
      platform: process.platform,
      arch: process.arch,
      sampleWindowMs: Date.now() - begin,
      failures,
      alerts: summary(alertMs),
      corrections: summary(correctionMs),
    }),
  )
} finally {
  service.kill("SIGTERM")
  await service.exited
  core?.close()
  await server.stop(true)
  await rm(dir, { recursive: true, force: true })
}
