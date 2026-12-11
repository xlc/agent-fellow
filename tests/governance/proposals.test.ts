import { expect, test } from "bun:test"
import {
  type GovernanceView,
  nextGovernanceStep,
} from "../../src/governance/proposals.ts"
import {
  type ApprovedProposal,
  callIdentity,
} from "../../src/governance/referenda.ts"

const proposal = {
  genesis: "0x01",
  call: "0x4301",
  track: 1,
  origin: "0x03",
  enactment: { kind: "after", blocks: 1 },
} as const satisfies ApprovedProposal
const permissions: Parameters<typeof nextGovernanceStep>[1] = {
  allowProposal: true,
  vote: "aye" as const,
  submission: "existing-preimage",
  account: "public-fixture",
}
const ongoing = {
  kind: "ongoing" as const,
  votable: true,
  needsDecisionDeposit: true,
  vote: null,
}
function view(overrides: Partial<GovernanceView> = {}): GovernanceView {
  return {
    genesis: proposal.genesis,
    blockHash: "0x10",
    async *pages() {
      yield { kind: "complete", blockHash: "0x10" }
    },
    async preimage() {
      return null
    },
    async poll(index, _proposal, account) {
      expect([index, account]).toEqual([7, permissions.account])
      return ongoing
    },
    ...overrides,
  }
}
test("proposal preparation waits for agreeing preimages and reports the operator prerequisite", async () => {
  const signal = AbortSignal.timeout(2000)
  const absent = view(),
    present = view({ preimage: async () => proposal.call }),
    wrong = view({ preimage: async () => "0x4302" })
  const next = (a: GovernanceView, b: GovernanceView, p = permissions) =>
    nextGovernanceStep(proposal, p, null, a, b, signal)
  const { hash: callHash, length } = callIdentity(proposal.call)
  const operation = {
    kind: "submit" as const,
    callHash,
    length,
    track: proposal.track,
    origin: proposal.origin,
    enactment: proposal.enactment,
  }
  const unreadable = view({
    preimage: async () => {
      throw new Error("Unexpected preimage read")
    },
  })
  expect(
    await next(unreadable, unreadable, { ...permissions, submission: null }),
  ).toEqual({ kind: "blocked", reason: "submission-not-permitted" })
  expect(await next(absent, absent)).toEqual({
    kind: "blocked",
    reason: "operator-preimage",
  })
  expect(
    await next(absent, absent, { ...permissions, submission: "inline" }),
  ).toEqual({
    kind: "prepare",
    request: { operation, representation: "inline" },
  })
  expect(
    await next(absent, absent, { ...permissions, submission: "note-preimage" }),
  ).toEqual({
    kind: "prepare",
    request: { operation: { kind: "note-preimage", callHash, length } },
  })
  expect(
    await next(absent, absent, {
      ...permissions,
      allowProposal: false,
      submission: "note-preimage",
    }),
  ).toEqual({ kind: "wait", reason: "vote-only" })
  expect(await next(present, absent)).toEqual({
    kind: "wait",
    reason: "differing-heads",
  })
  expect(await next(present, wrong)).toMatchObject({
    kind: "blocked",
    reason: "preimage-mismatch",
  })
  expect(await next(present, present)).toEqual({
    kind: "prepare",
    request: { operation, representation: "lookup" },
  })
  await expect(
    next(
      view({
        preimage: async () => {
          throw new Error("missing state")
        },
      }),
      absent,
    ),
  ).rejects.toThrowErrorMatchingSnapshot()
})
test("a selected referendum stays fixed across a closed poll, fork, and opposite vote", async () => {
  const signal = AbortSignal.timeout(2000)
  const poll = (value: Awaited<ReturnType<GovernanceView["poll"]>>) =>
    view({ poll: async () => value })
  const open = view(),
    voted = poll({ ...ongoing, vote: "aye" }),
    opposite = poll({ ...ongoing, vote: "nay" }),
    closed = poll({ kind: "closed" })
  const next = (a: GovernanceView, b: GovernanceView) =>
    nextGovernanceStep(proposal, permissions, 7, a, b, signal)
  expect(
    await nextGovernanceStep(
      proposal,
      { ...permissions, submission: null },
      7,
      open,
      open,
      signal,
    ),
  ).toMatchObject({ request: { operation: { kind: "vote", index: 7 } } })
  expect(await next(open, open)).toEqual({
    kind: "prepare",
    request: {
      operation: {
        kind: "vote",
        index: 7,
        account: permissions.account,
        vote: "aye",
      },
    },
    needsDecisionDeposit: true,
  })
  expect(await next(voted, voted)).toMatchObject({
    kind: "finished",
    reason: "already-voted",
  })
  expect(await next(voted, open)).toMatchObject({ kind: "wait" })
  expect(await next(opposite, opposite)).toEqual({
    kind: "blocked",
    reason: "opposite-vote",
    needsDecisionDeposit: true,
  })
  expect(await next(closed, open)).toMatchObject({ kind: "wait" })
  expect(await next(closed, closed)).toEqual({
    kind: "finished",
    index: 7,
    reason: "closed",
  })
  const replaced = poll({ kind: "replaced" })
  expect(await next(replaced, replaced)).toMatchObject({
    kind: "finished",
    reason: "replaced",
  })
  const waiting = poll({ ...ongoing, votable: false })
  expect(await next(waiting, waiting)).toMatchObject({
    kind: "blocked",
    reason: "not-votable",
  })
  await expect(
    next({ ...open, genesis: "0x02" }, open),
  ).rejects.toThrowErrorMatchingSnapshot()
})
