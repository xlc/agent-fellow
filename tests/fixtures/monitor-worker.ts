import { serveMonitor } from "../../src/monitor/monitor.ts"
import { monitorReplayFixture } from "./monitor-replay.ts"

await serveMonitor(async ({ repo, output, signal }) => {
  const expected = repo.readCheckpoint()
  if (!expected.active) {
    await output.evaluation("started")
    const { result } = monitorReplayFixture()
    const block = {
      ...result.block,
      parentHash: repo.genesis,
      stateRoot: repo.genesis,
    }
    const generation = repo.beginGeneration(block)
    repo.completeGeneration(generation, block.hash)
    const committed = repo.activateGeneration({
      expected,
      generation,
      best: { block, watch: { keys: [], mainTriePrefixes: [] }, runtimes: [] },
      finalized: block,
      changes: [],
      path: [],
      observations: [],
      results: [result],
    })
    await output.evaluation("finished")
    await output.publish(committed.sequence, {
      block: result.block,
      finalized: result.block,
    })
  }
  if (!signal.aborted)
    await new Promise<void>((resolve) =>
      signal.addEventListener("abort", () => resolve(), { once: true }),
    )
})
