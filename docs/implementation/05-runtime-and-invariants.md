# 05. Runtime selection, migrations, and issuance invariants

## Remaining accounting investigation

Keep native DOT issuance diagnostic. The pinned Asset Hub scan at block 24,216,168 found that reported issuance was 5,141,481,377,876 plancks below the sum of free and reserved balances across 1,957,538 accounts. The diagnostic reports the signed difference as unsupported. [Pinned data and runtime source](../operations.md#asset-hub-accounting-verification)

1. Compare full historical account sums and issuance across the documented migration boundaries, and trace any change in the difference to issuance-adjustment events or other accounting operations. The closing XCM checking-account adjustment reconciles exactly. Verify the source and sign of each adjustment. The [balance implementation and migration accounting](../operations.md#asset-hub-accounting-verification) establish how to count holds, reserves, freezes and inactive issuance.
2. Before enabling evaluated issuance results, reconcile the formula with an independent full scan at the pinned hash. Cover account creation and reaping, holds and reserves, legitimate issuance changes, and a known violation. Verify recovery from deferral after a missed completion event against a full scan that includes changes during deferral. Keep the diagnostic until the evidence establishes the relation.
3. For any future migration that changes the relation or its layout, verify the deployed migration tuple, cursor mapping, failure state and positive completion evidence. Defer accounting while an affected migration runs. Add a transitional branch only with reviewed rules, explicit codecs and a full-scan fixture for mixed layouts and copied entries.
4. Before enabling an accounting-triggered Pause, exercise the verified issuance result in the core. Confirm a current evaluated violation authorizes the rule and an evaluated pass resolves the incident. Verify that unavailable accounting outcomes and migration-health results cannot initiate a Pause.

The [runtime suite](../../tests/runtime) covers profile selection, incompatible bytes, progress tracking and the pinned Asset Hub layouts. The [CLI runtime fork](../../tests/integration/layout.test.ts) exercises layout selection and restores migration state on the replacement branch. [Invariant authoring guide](../writing-invariants.md#runtime-aware-invariants)
