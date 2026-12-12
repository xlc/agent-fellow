# Collectives Scheduler lookups point to empty agenda slots

Verified on 11 December 2026 at finalized Collectives block **10,310,574** (`0x2d937f28290f59a99b86531e5b8ad663bcdc2373dc8ed7763d2ce996b358fc8c`, runtime spec version `2007000`). Invariant `collectives-scheduler`.

A name in `Scheduler.Lookup` should resolve to an agenda task with the same name. The runtime can retain failed agenda records after removing their lookup. The entries below are lookup records whose agenda slots are empty. [Scheduler task placement](https://github.com/paritytech/polkadot-sdk/blob/0ef46015315b7fb3579422d3ce0f20951dc36d7d/substrate/frame/scheduler/src/lib.rs#L991-L1002) · [Scheduler task servicing](https://github.com/paritytech/polkadot-sdk/blob/0ef46015315b7fb3579422d3ce0f20951dc36d7d/substrate/frame/scheduler/src/lib.rs#L1302-L1394)

## Root cause and current status

**These are residual records from a patched Scheduler bug.** At Collectives block 5,837,434, the first named task occupied agenda slot `(5,837,435, 0)`. At block 5,837,435, that slot became empty while its `Scheduler.Lookup` entry remained. The second stale lookup has the same empty-slot shape at block 5,842,897. Both blocks used the old runtime spec `1004000`.

The old `service_agenda` removed a task from the agenda before checking its weight. If the early weight check postponed the task, it broke out without replacing the task, while its name lookup remained. [SDK PR #7790](https://github.com/paritytech/polkadot-sdk/pull/7790) changed that branch to put the task back and report an incomplete agenda. The two lookups still pointed to empty slots at finalized Collectives block 10,313,720 (runtime `2007001`); the code fix did not remove those records. No current path reproducing this particular loss was found.

## Remediation status

State cleanup required for the two orphaned lookups. The creation bug is fixed; migration design is deferred.

## Evidence

Both lookup entries refer to absent agenda records.

| Task ID | Agenda block | Slot |
| --- | ---: | ---: |
| `0xe492436ec0a0e5c41512d77b22bffad5c121081ad7ac6e51f751b867fc8c3181` | 5,837,435 | 0 |
| `0x2b3f31ce18f6c674672d779600b06bd41a848e42405a2241bf98c04203b92a6a` | 5,842,897 | 0 |
