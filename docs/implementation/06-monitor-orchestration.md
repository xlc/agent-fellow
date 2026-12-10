# 06. Monitor synchronization and atomic transitions

## Remaining verification

- Run the integrated fork across a runtime or migration layout change. Compare the replacement branch with independent pinned state, including its storage coverage, selected layout, migration observation and check outcome. Include a branch where newly declared storage cannot be fetched. Verify the previous durable checkpoint survives. [Runtime and invariant fixtures](05-runtime-and-invariants.md)
- Measure the production writer with the intended watch set. Include a slow evaluation followed by ordered catch-up, unchanged heads, a feed gap and buffer overflow. Compare average processing time with the observed block interval and verify alert and correction latency before finality. [Integration and performance workloads](10-integration-and-operations.md#benchmarks)

The [CLI and pipe fixtures](../../tests/integration/chain.test.ts) exercise loss of RPC during snapshot import, independent monitor supervision, pre-finality delivery, fork correction and durable restore. The pipe fixture withholds reads while best and finality advance, removes a rollback link from the stopped fixture and verifies that pending corrections replay before readiness on a freshly rebuilt generation. The [monitor suite](../../tests/monitor) covers checkpoint faults, replication, output ordering and bounded head recovery. [Synchronization contracts](../architecture.md#forks-and-rollback)
