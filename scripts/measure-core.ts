import { mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { loadConfig, monitorConfig } from "../src/config.ts"
import { claimNotification, finishNotification } from "../src/core/actions.ts"
import {
  applyAcknowledgment,
  isAcknowledged,
} from "../src/core/chat-commands.ts"
import { PROTOCOL_VERSION, type ResultFrame } from "../src/core/protocol.ts"
import { handleResult } from "../src/core/rules.ts"
import {
  openCoreDatabase,
  recordMonitorFinality,
} from "../src/db/core-repository.ts"
import { loadInvariants } from "../src/invariants/definition.ts"
import { operatorStatus } from "../src/operator/status.ts"
import type { Hex } from "../src/types.ts"

function latency(values: number[]) {
  const ordered = values.toSorted((a, b) => a - b)
  const percentile = (rank: number) =>
    ordered[Math.ceil(ordered.length * rank) - 1]
  return {
    samples: values.length,
    medianMs: percentile(0.5),
    p95Ms: percentile(0.95),
  }
}

function measure<T>(samples: number[] | undefined, work: () => T) {
  if (!samples) return work()
  const started = performance.now()
  const result = work()
  samples.push(performance.now() - started)
  return result
}

const hash = (chain: number, height: number, branch = 0): Hex =>
  `0x${chain.toString(16).padStart(2, "0")}${height.toString(16).padStart(60, "0")}${branch.toString(16).padStart(2, "0")}`
const config = await loadConfig(
  fileURLToPath(new URL("../config.example.ts", import.meta.url)),
)
const chains = await Promise.all(
  config.chains
    .filter(({ monitor }) => monitor)
    .map(async (chain, index) => ({
      chain,
      index,
      sequence: 0,
      checks: (await loadInvariants(monitorConfig(config, chain))).map(
        ({ reference: { id }, definition: { revision } }) => ({
          id,
          revision,
          alerts: config.rules.some(
            ({ sourceGenesis, checkId, status, actions }) =>
              sourceGenesis === chain.genesis &&
              checkId === id &&
              status === "error" &&
              actions.some(({ kind }) => kind === "notify"),
          ),
        }),
      ),
    })),
)
const [first] = chains
const check = first?.checks.find(({ alerts }) => !alerts)
if (!first || !check) throw new Error("Missing measurement checks")
const issue = {
  id: "measurement",
  genesis: first.chain.genesis,
  checkId: check.id,
  revision: check.revision,
  status: "error" as const,
}
const directory = mkdtempSync(join(tmpdir(), "fellow-core-measure-"))
config.dataDirectory = directory
const path = join(directory, "agent.sqlite")
const core = openCoreDatabase(path)
let rounds = 0
let blocks = 0
const counts = (query: string) => core.native.query(query).all()
const bytes = () => ({
  database: statSync(path).size,
  wal: statSync(`${path}-wal`, { throwIfNoEntry: false })?.size ?? 0,
})

try {
  const started = performance.now()
  for (const targetRounds of [100, 1000]) {
    const receipt: number[] = []
    const correction: number[] = []
    const claim: number[] = []
    const status: number[] = []
    const acknowledgment: number[] = []
    while (rounds < targetRounds) {
      rounds++
      const time = 1_000_000 + rounds * 12_000
      const recent = rounds > targetRounds - 100
      for (const monitor of chains) {
        const { chain, index, checks } = monitor
        const fork = monitor === first && rounds % 20 === 0
        const lastBranch = fork ? 1 : 0
        for (let branch = 0; branch <= lastBranch; branch++) {
          const sequence = ++monitor.sequence
          const block = { hash: hash(index, rounds, branch), number: rounds }
          const correctionCount = branch === 0 ? 0 : checks.length
          if (correctionCount) {
            measure(recent ? correction : undefined, () => {
              for (let ordinal = 0; ordinal < correctionCount; ordinal++)
                handleResult(
                  core,
                  config,
                  {
                    version: PROTOCOL_VERSION,
                    genesis: chain.genesis,
                    kind: "correction",
                    id: `${chain.genesis}:${sequence}:${ordinal}`,
                    sequence,
                    block,
                    orphanedResultId: `${chain.genesis}:${sequence - 1}:${ordinal}`,
                  },
                  time,
                )
            })
          }

          for (const [offset, { id, revision, alerts }] of checks.entries()) {
            const frame: ResultFrame = {
              version: PROTOCOL_VERSION,
              genesis: chain.genesis,
              kind: "result",
              id: `${chain.genesis}:${sequence}:${correctionCount + offset}`,
              sequence,
              block,
              checkId: id,
              revision,
              observedAt: time,
              runtime: "measurement",
              branch: "stable",
              outcome:
                alerts && rounds % 25 < 4
                  ? {
                      kind: "evaluated",
                      status: "error",
                      message: "Measurement finding",
                      details: {
                        count: 12,
                        amount: "1267650600228229401496703205376",
                      },
                    }
                  : { kind: "evaluated", status: "ok" },
            }
            measure(recent ? receipt : undefined, () =>
              handleResult(core, config, frame, time),
            )
          }
          blocks++
          for (;;) {
            const started = performance.now()
            const work = claimNotification(core, time, {
              knownIssues: config.knownIssues,
            })
            if (!work) break
            if (recent) claim.push(performance.now() - started)
            finishNotification(
              core,
              work.request.attemptId,
              {
                status: "delivered",
                receipt: { messageId: work.request.deliveryId },
              },
              undefined,
              time,
            )
          }
          // The first block in a fork can produce alerts, but only its replacement finalizes.
          if (branch === lastBranch)
            recordMonitorFinality(core, chain.genesis, {
              kind: "ready",
              sequence,
              block,
              finalized: block,
            })
        }
      }
    }

    const acknowledgmentConfig = { ...config, knownIssues: [issue] }
    for (let i = 0; i < 25; i++) {
      measure(acknowledgment, () =>
        applyAcknowledgment(
          core,
          acknowledgmentConfig,
          {
            providerId: "measurement",
            eventId: `${targetRounds}:${i}`,
            ownerUserId: "measurement",
            destination: "measurement",
          },
          { kind: "ack", issueId: issue.id },
        ),
      )
      if (!isAcknowledged(core, issue))
        throw new Error("Measurements require an active acknowledgment")
      const started = performance.now()
      const summary = await operatorStatus(
        config,
        undefined,
        1_000_000 + targetRounds * 12_000,
      )
      status.push(performance.now() - started)
      if (
        !summary.coreAvailable ||
        summary.chains.some(({ checks }) =>
          checks.some(({ result }) => result?.blockNumber !== targetRounds),
        )
      )
        throw new Error("Measurements require a current result for every check")
    }
    const beforeCheckpoint = bytes()
    const checkpoint = core.native
      .query<{ busy: number }, []>("PRAGMA wal_checkpoint(TRUNCATE)")
      .get()
    if (checkpoint?.busy !== 0)
      throw new Error("Could not checkpoint the measurement database")
    console.log(
      JSON.stringify({
        rounds,
        blocks,
        elapsedMs: performance.now() - started,
        receipts: counts(
          "SELECT json_extract(payload,'$.kind') AS kind, json_extract(payload,'$.outcome.status') AS status, count(*) AS rows FROM observations GROUP BY 1,2",
        ),
        actions: counts("SELECT kind,count(*) AS rows FROM actions GROUP BY 1"),
        attempts: counts(
          "SELECT status,count(*) AS rows FROM attempts GROUP BY 1",
        ),
        beforeCheckpoint,
        afterCheckpoint: bytes(),
        pages: counts("PRAGMA page_count"),
        freePages: counts("PRAGMA freelist_count"),
        pageSize: counts("PRAGMA page_size"),
        latency: {
          receipt: latency(receipt),
          correction: latency(correction),
          claim: latency(claim),
          status: latency(status),
          acknowledgment: latency(acknowledgment),
        },
      }),
    )
  }
} finally {
  core.native.close(true)
  rmSync(directory, { recursive: true, force: true })
}
