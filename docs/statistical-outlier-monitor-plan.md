# Statistical balance outlier monitoring

Monitor every `System.Account` row on a configured chain. For each consecutive best block with a compatible parent storage layout, compute the change in `free + reserved` for each touched account. The storage feed supplies touched keys. Pinned reconciliation supplies the net writes and deletions when a direct child's feed coverage is unavailable. Account creation or deletion uses zero at the missing endpoint. Reordering funds between free and reserved leaves the total unchanged. The data describes native balance movements from all causes, including fees and rewards. Movements that offset within a block are invisible to a state comparison.

| Detector | Observation | Scoring opportunity |
| --- | --- | --- |
| Balance change | Absolute net change for one account | Each complete consecutive block |
| Balance activity burst | Count of nonzero account changes and total magnitude of decreases | At the end of a complete, aligned block window |

The burst fires when either metric exceeds its own cutoff. Counts represent account-block pairs, so an account changed in multiple blocks contributes multiple observations. Amounts and totals use exact integers in native base units.

## Fitting and coverage

Use rolling nearest-rank percentiles with strict exceedance. Fit once per scoring window from the latest complete finalized training windows available before it. Record the training range, sample size, cutoff, and policy revision with each finding. Require the configured minimum number of ranks above a cutoff and limit how far the eligible history can lag. Zero-change blocks count in burst coverage and contribute no size samples. A skip, incompatible layout, or decode failure leaves a sample gap. Every block in the training range and in a scored burst window must have a sample on the relevant branch.

Reuse the state monitor's single writer, storage watch, rollback, and ordered outbox. Persist facts and findings when the corresponding state checkpoint commits. On a reorganization, restore or retract previous findings by source block hash. Each balance-change occurrence also carries its account identity. Burst sources are the closing blocks. Use the existing notification readiness and delivery correction flow. Statistical findings are review evidence with notification-only authority.

Settings changes take effect at aligned window boundaries and retain compatible facts. The measurement changed when the state detector replaced the statistical transfer pilot, so the migration starts a fresh cohort. The historical transfer collector and replay measure event activity. State calibration needs consecutive account-state samples.

## Calibration and rollout

1. Gather contiguous finalized state samples from the intended chain in shadow mode, including quiet periods, heavy activity, and a representative holdout. Record missing blocks and why they were missed. Check a sample of block facts independently by comparing the account maps before and after each block.
2. Compare cutoffs and reviewed findings across separate fitting and holdout periods. Tune the balance-change and burst percentiles independently. Measure how often insufficient tail ranks, gaps, and finality lag make the model unavailable. Choose a window width that meets the tolerable burst delay.
3. Measure the extra cold snapshot, steady-state processing, gap reconciliation, SQLite growth, and restart cost against the same chain with the feature disabled. Keep measurements per chain. Exercise zero activity, deletions, skipped blocks, finality, and fork correction against pinned Chopsticks state.
4. Review shadow findings and the notice rate before setting `notificationId`. Keep the chosen settings and review budget specific to each chain. [Operator setup](operations.md#monitor-native-balance-outliers) · [Repository verification](v1-implementation-plan.md#verification-and-performance-acceptance)
