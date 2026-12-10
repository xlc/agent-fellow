# Operations

This document describes the planned V1 operating model for `agent-fellow`. Endpoint capabilities, capacity budgets, and first-run commands depend on the integration prototype.

## Startup, recovery, and latest-state behavior

### Cold start

1. Connect, verify genesis hash and required capabilities, and subscribe to finalized heads.
2. Select a fixed finalized block B and retain access for the complete download.
3. Stream all main and child storage into an inactive database generation in bounded batches.
4. Load the completed generation into memory.
5. Resolve its runtime and migration context, build supported invariants, and calculate initial outcomes.
6. Atomically activate the generation with its checkpoint and initial outbox records.
7. Synchronize from B to the latest finalized target and enter live monitoring.

While downloading, remember the latest finalized head rather than accumulating an unlimited block queue. If B becomes unavailable before completion, discard the incomplete generation and retry at a newer finalized block.

### Warm start

Open the database, validate its chain identity and local schema, and stream the active generation into memory. Rebuild invariant graphs from that local state, then synchronize to the latest finalized head before authorizing current-state actions.

Warm startup avoids the network snapshot download. Large aggregates still require an initial O(M) calculation over their M relevant entries.

### Recovery after gaps or lag

Request a complete diff from the durable checkpoint to the latest finalized head. Intermediate blocks need not be downloaded or evaluated.

If the endpoint cannot supply that comparison, or recovery is no longer economical, download a fresh latest-state snapshot. This is expected recovery behavior, not a permanent monitoring failure.

Record the source and target of skipped intervals for diagnostics. The service promises assessment of the states it actually observes, not detection of every transient historical violation.

Use bounded prefetch and one state-transition writer. Coalesce pending finalized heads when behind. Never merge independently received diffs unless they form a validated sequence with complete coverage.

Migration detection and invariant selection must work from current state even when all migration events were missed.

## Configuration surface

Expose operational choices rather than switches for already-fixed architectural decisions.

Configure:

- Chain labels, expected genesis hashes, RPC endpoints, and connection/retry limits.
- Invariant modules, supported runtime profiles, and semantic settings.
- Database directory, snapshot batch limits, fetch concurrency, and retention.
- Freshness requirements for automated actions.
- Migration-specific progress expectations where supported.
- Explicit proposal/vote permissions and proxy signing configuration.
- Notification command, destination, credentials, and delivery retry settings.
- Executable check commands/intervals and explicit environments.
- Dry-run mode.

Full state coverage, persistent snapshots, trusted RPC, one monitor per chain, and latest-state recovery are the baseline behavior. Invariants own their runtime compatibility and migration semantics.

## Deployment and upgrades

- Keep the data directory on persistent storage. Budget space for the active state, an incoming snapshot generation, and the SQLite WAL. Reclaim obsolete generations in bounded batches after activation.
- Apply the core and monitor migrations before starting writers. Restore each monitor from its active generation and synchronize it to the latest finalized state before allowing automated actions.
- Exercise startup, recovery, and action eligibility in dry-run mode before enabling proposal and voting permissions. Verify the chain identity, main and child storage coverage, and freshness of supported results on the intended endpoints.
- Keep the primary Fellowship key outside the service. Validate the restricted proxy and its authorized calls against the governance runtime before enabling signing.

See [verification and performance acceptance](v1-implementation-plan.md#verification-and-performance-acceptance) for the integration checks and measurements that establish deployment budgets.
