# 06. Monitor synchronization and atomic transitions

## Remaining verification

- Measure the production writer with the intended watch set. Include a slow evaluation followed by ordered catch-up, unchanged heads, a feed gap and buffer overflow. Compare average processing time with the observed block interval and verify alert and correction latency before finality. [Integration and performance workloads](10-integration-and-operations.md#benchmarks)

The [runtime fork fixture](../../tests/integration/layout.test.ts) verifies that losing the new prefix leaves the old checkpoint intact. It compares both sibling layouts with their pinned raw rows and decoded balances, including deferral while the migration stores incompatible bytes.

The [CLI and pipe fixtures](../../tests/integration/chain.test.ts) exercise loss of RPC during snapshot import, independent monitor supervision, pre-finality delivery, fork correction and durable restore. The pipe fixture withholds reads while best and finality advance, removes a rollback link from the stopped fixture and verifies that pending corrections replay before readiness on a freshly rebuilt generation. The [monitor suite](../../tests/monitor) covers checkpoint faults, replication, output ordering and bounded head recovery. [Synchronization contracts](../architecture.md#forks-and-rollback)
