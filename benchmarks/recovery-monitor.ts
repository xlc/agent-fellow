import { Database } from "bun:sqlite"
import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { loadInvariants } from "../src/invariants/definition.ts"
import { followSelectedHeads, openMonitorSource } from "../src/monitor/main.ts"
import { serveMonitor } from "../src/monitor/monitor.ts"
import { InvariantRegistry } from "../src/runtime/registry.ts"

const fault = process.argv[2]
assert(fault === "feed-gap" || fault === "overflow")
await serveMonitor(async (session) => {
  const { config, output } = session
  const registry = new InvariantRegistry(await loadInvariants(config))
  const source = await openMonitorSource(session)
  const capacity = config.limits.maxBufferedHeads
  let armed = false
  let injected: { hash: string; start: number; height: number } | undefined
  let finished = false
  const writes = source.writesAt.bind(source)
  source.writesAt = async (hash, watch, waitMs, signal) => {
    if (!armed || injected) return writes(hash, watch, waitMs, signal)
    injected = {
      hash,
      start: performance.now(),
      height: source.getBestHead().number,
    }
    console.error(JSON.stringify({ phase: "inject", fault, ...injected }))
    if (fault === "overflow") {
      // Let two real heads queue behind the recovery scan, then restore the usual capacity
      // as soon as the production buffer discards that work.
      config.limits.maxBufferedHeads = 2
      signal.addEventListener(
        "abort",
        () => {
          config.limits.maxBufferedHeads = capacity
        },
        { once: true },
      )
    }
    return {
      blockHash: hash,
      coverage: "partial",
      covered: { keys: [], mainTriePrefixes: [] },
      changes: [],
    }
  }
  const publish = output.publish.bind(output)
  output.publish = (seq, ready) => {
    if (ready && injected && !finished && ready.number >= injected.height) {
      const db = new Database(config.statePath, { readonly: true })
      try {
        const skipped = db
          .query(
            "SELECT json_extract(from_block, '$.number') AS source, json_extract(to_block, '$.number') AS target FROM sync_events WHERE reason='overflow' ORDER BY id DESC LIMIT 1",
          )
          .get()
        if (fault === "overflow") assert(skipped, "The buffer did not overflow")
        const record = {
          fault,
          omitted: injected.hash,
          ready,
          elapsedMs: performance.now() - injected.start,
          skipped,
        }
        writeFileSync(
          join(dirname(config.statePath), "recovery.json"),
          JSON.stringify(record),
        )
        finished = true
      } finally {
        db.close()
      }
    }
    if (ready) armed = true
    return publish(seq, ready)
  }
  try {
    await followSelectedHeads(source, registry, session)
  } finally {
    source.close()
  }
})
