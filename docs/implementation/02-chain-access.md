# 02. Chain access follow-ups

## Source verification

- In `tests/chain/source.test.ts`, exercise a disconnect with active readers and a paged snapshot interrupted after a batch has been emitted. Verify that stale session events cannot establish coverage and that an unresolved exact read or interrupted stream emits no completion.
- Verify that raw reads still succeed for the affected scope after codec selection fails. Reuse the test metadata that includes a non-reversible map key.

## Optional recovery optimization

Measure pinned enumeration and gap recovery with the actual watch set before adding bucket reuse. If measurements justify it, split large fixed-width maps into disjoint buckets covering the whole declaration, including empty buckets. Reuse a cached bucket only when its coverage is known and a verified commitment at the target establishes both the trie path and the contents. Enumerate when the evidence is missing, stale, ambiguous across layouts, or unsupported. [Merkle value response](https://paritytech.github.io/json-rpc-interface-spec/api/chainHead_v1_follow.html#operationstorageitems)

If enabled, verify reuse for an unchanged bucket, enumeration after a path or layout mismatch, and detection of new entries in an empty bucket. Include equal Merkle values at different paths in the fixture.

[Monitor orchestration](06-monitor-orchestration.md#prepare-the-selected-state) owns reconciliation and checkpoint decisions. [Release verification](10-integration-and-operations.md#ci-and-live-verification) exercises the assembled service on the deployment watch set.
