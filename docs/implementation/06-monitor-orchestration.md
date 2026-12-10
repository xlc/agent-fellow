# 06. Monitor synchronization and atomic transitions

Run one monitor subprocess and one state-transition writer per genesis hash. The monitor maintains a complete view of the declared storage at its applied best block. It evaluates the selected best head before finality and uses finality to bound rollback.

## Ownership and handoffs

- Own `src/monitor/index.ts`, `main.ts`, `monitor.ts`, `synchronizer.ts`, `snapshot.ts`, `transition.ts`, and `tests/monitor/`. Keep the subprocess lifecycle and delivery in `monitor.ts`, head selection and recovery in `synchronizer.ts`, generation import and restore in `snapshot.ts`, and synchronous application, settlement, and commit in `transition.ts`.
- Use `StateSource`, `StateRepository`, `StateStore`, `ReactiveSdk`, and the [monitor protocol](../architecture.md#reliable-monitor-protocol). Use [05](05-runtime-and-invariants.md) for selectors, declarations, and outcomes. Agree with [07](07-core-incidents-and-scripts.md) on replay, correction identity, and current-head readiness. Core owns alert delivery, rules, and signing.
- Start with fakes for the source, repository, and runner. Drive best, finality, write coverage, and I/O completion independently in the same fixture. Reuse it with the real repository and runner before integrating the production source.

## Session and work loop

1. Exercise `src/monitor/main.ts` through the core supervisor and configured endpoint. The child loads the owner-configured definitions, verifies the RPC genesis and starts `followSelectedHeads()` under the pipe session.
2. Verify bounded restart backoff after source failure or an unavailable retained pin. Exercise a lost connection during a generation import and a warm restart with undelivered corrections.
3. Drive the existing head subscription and transition writer with Node-hosted Chopsticks storage changes in unit 10. Cover a stalled external pipe while best and finalized heads advance.

## Establish a checkpoint

**Cold start or rebuild.** Use `prepareColdStart()` for an empty checkpoint. Invoke its activation callback while the target pin and run deadline remain valid. Adopt the returned runner after activation. If an existing rollback path is unusable, rebuild from verified pinned state and include corrections for orphaned observations in the replacement commit. Schedule bounded cleanup of abandoned and retired generations.


**Warm start.** Pass the selected run to `MonitorTransitions.prepare()` and call its synchronous commit under the valid pin. The writer restores persisted state, reselects branches, repairs the last reverse delta on a same-hash refresh and commits corrections ahead of replacement results. Use the returned checkpoint when publishing readiness. Exercise this path through the service entry point after a disconnected interval.


## Prepare the selected state

1. Resolve target runtime metadata and control coverage at the selected hash, including the execution runtime when the profile needs it. Run the runner's preflight on staged raw control values to obtain the active declarations for each branch. Fetch newly required coverage at the same hash and repeat preflight as needed to resolve the declaration set. Use the union of control and active branch watches. Require complete coverage before a branch can read its data.
2. Call `prepareStorage()` with the source, target pin, previous context, resolved watch and bounded feed wait. Pass an explicit feed gap when reported. The returned changes include pinned recovery for missing coverage and deletions for scopes leaving the watch. Apply them only after the session and checkpoint are revalidated.
3. Use `downloadGeneration()` for cold imports. Activate the completed generation after evaluation and rollback preparation.
4. On lag or a fork, use `planRollback()` with the pinned target ancestry. Apply the returned reverse path newest-first in staging, including source watches, runtime references, and migration observations. Use its orphan IDs in the replacement commit. Use complete replacement writes in parent order when the bounded replay can establish coverage at each retained checkpoint. Otherwise reconcile the declared state at the pinned latest best and store a single net transition from a recoverable ancestor. If a fork falls inside an existing net transition, undo to its source and reconcile from there. If the local path is unusable, rebuild from verified pinned state. Record skipped evaluation intervals and keep unavailable historical migration timings unknown. Evaluate each retained best-head event during ordinary catch-up. During recovery, replay intermediate state internally and evaluate the selected target.
5. A net transition's reverse delta must restore the source watched snapshot, including addresses present only at one endpoint and the source control context. Its source must link to the retained rollback path or be the verified finalized baseline. Before committing a replacement, classify all results on the replaced suffix against verified target ancestry. Use result block identities even when the stored undo path skipped their heights. Keep still-canonical results and stage one correction per proven orphan, whether its result was acknowledged or still pending. If ancestry needed for the rollback boundary or corrections is unavailable, remain ineligible until retry or resynchronization can establish it.

## Advance finality

Run `MonitorTransitions.advanceFinality()` from the single writer, including when the best head stays unchanged. A false result means the boundary is on an incoming branch or ahead of applied state. Revoke readiness and retry after a compatible best transition. Resynchronize the source on conflicting finalized ancestry. The method preserves newer undo when rebasing inside a net interval. Schedule bounded repository cleanup after the durable boundary advances.

## Apply, settle, and commit

Give each evaluation one wall-clock deadline from the start of pinned reads through computation and settlement. An occasional run may span several block intervals. Call the run’s `check()` after synchronous settlement and immediately before the SQLite commit. If a run expires, abandon tentative work and restore the durable checkpoint before the next evaluation. The core supervisor must be able to stop a monitor stuck in synchronous check code, since that subprocess cannot service its own timer. On restart, read the actual committed checkpoint and outbox.

1. Finish RPC work and construct the final raw delta before mutating live state. In one synchronous outer MobX action apply the staged raw state and target context. Resolve selectors against the complete state and dispose obsolete branch scopes before affected decoders can run. Build compatible branches once their coverage is present. Keep intermediate rollback and replay states out of the live computation graph.
2. Drain collection operators to stability. Evaluate affected checks and reuse settled outcomes for the rest. Preserve evaluated, deferred, unsupported, and execution-error outcomes. A local check error becomes that check's outcome. A shared application or settlement failure requires rebuilding memory from the durable checkpoint before retrying.
3. Pass the prepared raw changes, rollback path, metadata, observations, settled outcomes, and orphan IDs to the repository's synchronous commit or activation operation. Include any finality update that is part of the prepared replacement. Use the time the target was observed as best for live evaluations, including those queued during a slow run. Preserve it through delivery so queue time counts toward freshness. If framing or commit fails, discard tentative memory and restore the last durable checkpoint before proceeding.

## Deliver committed frames

- Use the session’s output to revoke readiness on a branch switch, buffer overflow, entry to recovery or source loss.
- After each commit, publish its sequence and eligible best block through `MonitorOutput`. The pipe session handles startup replay, heartbeats and ACKs.
- Send ready health only for the committed hash, number, and sequence after all pending frames through that checkpoint have been written. Before writing ready, verify the session and that the committed target remains on the selected branch within the bounded catch-up window. Ordinary descendant arrivals can leave this checkpoint eligible while its successor is evaluated. On a lost session, orphaned target, or overflow, revoke readiness until reconciliation completes. Readiness describes synchronization. The core checks the individual outcome and its age before signing. Heartbeats report liveness and leave the original observation time intact. Alerts and corrections can be delivered before finality.

## Acceptance

- **Replication:** Exercise cold import while heads advance, a superseded or incomplete snapshot, warm restart at the same hash with changed declarations, duplicate heads, writes arriving on either side of their head, and gaps. Hold one evaluation across several descendant heads within its deadline and verify ordered catch-up. Overflow the buffer separately and verify reconciliation at the latest head, preservation of committed evidence, and no publication from abandoned work. Cover exact absence, empty bytes, new and deleted prefix members, child reads, and watch expansion and contraction. Compare watched state with independent pinned reads and evaluated output with a full calculation at the selected hash.
- **Rollback and finality:** Exercise same-height and shorter replacements, a fork across a runtime or migration change, and a fork whose common ancestor is inside a net interval. Advance finality with best unchanged, including a rebase inside an older net interval with newer undo above it. Reopen the database and fork above the rebased boundary. Assert equivalence with pinned state and preserve the old boundary on incomplete reads, missing ancestry, or conflicting finality.
- **Atomicity:** Inject a failure after in-memory mutation, during the database transaction, during generation activation, and after commit before send. Verify the restored checkpoint, watches, undo, observations, sequence, and outbox agree with the database. Exercise a single-check error, a shared settlement failure, and deadline expiry during reads and synchronous evaluation. Assert only committed outcomes reach the pipe and no decoder sees incompatible bytes during a branch change.
- **Delivery and readiness:** Use the shared fixture to hold an ACK or block stdout, then advance the best head during delivery. Verify that a short same-branch delay preserves the original timestamp. Switch to a sibling or overflow the buffer and verify that the writer drops obsolete ready frames and revokes previously advertised readiness. Cover source loss, shutdown during I/O, restart with pending frames, corrections for both acknowledged and unacknowledged orphan results, and re-selection of a formerly orphaned block under a new sequence. Assert a stale result stays stale with fresh heartbeats.
- **Integration:** Keep the monitor on Bun and use Node-hosted Chopsticks for pinned fork state with independently driven best and finalized heads. Commit and deliver a result before finality, switch branches with missing writes, restart before ACK, and verify correction, replacement result, and subsequent pruning. Run `bun run check`, `bun run test`, and the integration scenario from [10](10-integration-and-operations.md).

See [forks and rollback](../architecture.md#forks-and-rollback), [atomic transition processing](../architecture.md#atomic-transition-processing), and [startup and recovery](../operations.md#startup-recovery-and-latest-state-behavior).
