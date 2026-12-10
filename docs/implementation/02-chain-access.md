# 02. Chain access follow-ups

## Source verification

- In `tests/chain/source.test.ts`, exercise a disconnect with active readers and a paged snapshot interrupted after a batch has been emitted. Verify that stale session events cannot establish coverage and that an unresolved exact read or interrupted stream emits no completion.
- Verify that raw reads still succeed for the affected scope after codec selection fails. Reuse the test metadata that includes a non-reversible map key.

## Pinned recovery reads

After a feed gap, exercise a complete read of the declared exact keys and paged enumeration of every watched main- and child-trie prefix at one pinned best hash. Include an inserted member, a deleted last member leaving an empty prefix, and an absent exact key. Compare with independent reads and require the completion event for the full watch set before accepting the result.

[Monitor orchestration](06-monitor-orchestration.md#prepare-the-selected-state) owns reconciliation and checkpoint decisions. [Release verification](10-integration-and-operations.md#ci-and-live-verification) exercises the assembled service on the deployment watch set.
