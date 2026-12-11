import { expect, test } from "bun:test"
import { getDynamicBuilder, getLookupFn } from "@polkadot-api/metadata-builders"
import {
  AccountId,
  decAnyMetadata,
  unifyMetadata,
} from "@polkadot-api/substrate-bindings"
import { collectives } from "../../.papi/descriptors/dist/index.js"
import { collectivesGenesis } from "../../src/chain/polkadot-genesis.ts"
import { fromHex, toHex } from "../../src/chain/rpc.ts"
import type { Hex } from "../../src/chain/source.ts"
import { validateConfig } from "../../src/config.ts"
import { outstandingSubmissions } from "../../src/core/governance-attempts.ts"
import {
  advancePause,
  type VerifiedTarget,
} from "../../src/core/governance-dispatcher.ts"
import { readyPauseClaims } from "../../src/core/pause-plans.ts"
import { MonitorReadiness } from "../../src/core/protocol.ts"
import { handleResult } from "../../src/core/rules.ts"
import { openCoreDatabase } from "../../src/db/core-repository.ts"
import type { GovernanceView } from "../../src/governance/proposals.ts"
import { callIdentity } from "../../src/governance/referenda.ts"
import { monitorReplayFixture } from "../fixtures/monitor-replay.ts"

// Call bytes from finalized Collectives extrinsics 10290584-2, 10255374-2, and 10303329-2.
const cases = [
  {
    mode: "submit",
    track: 11,
    rank: 1,
    index: 703,
    block: "0x124cf95ba231b8ccdfc3f00f14ab18fa7ebfb18b0f4ca2247c290c1819bd0749",
    member:
      "0x0c9b3e6a2fd9858cb1b14ebd3187f4418b40d7a1696e9562fd5db42e1343931e",
    owner: "0xccd87fa65729f7bdaa8305581a7a499aa24c118e83f5714152c0e22617c6fc63",
    origin: "0x3e09",
    originName: "RetainAt1Dan",
    submitted:
      "0x3d003e0901903f030c9b3e6a2fd9858cb1b14ebd3187f4418b40d7a1696e9562fd5db42e1343931e01000164000000",
    deposit: "0x3d01bf020000",
  },
  {
    mode: "submit",
    track: 13,
    rank: 3,
    index: 696,
    block: "0xf61a4d5cbf7bfc36626b13e47bf040f6e05053e07fe09711b7b87e31c73e6fb2",
    member:
      "0xf65f3cade8f68e8f34c6266b0d37e58a754059ca96816e964f98e17c79505073",
    owner: "0xf65f3cade8f68e8f34c6266b0d37e58a754059ca96816e964f98e17c79505073",
    origin: "0x3e0b",
    originName: "RetainAt3Dan",
    submitted:
      "0x3d003e0b01903f03f65f3cade8f68e8f34c6266b0d37e58a754059ca96816e964f98e17c7950507303000164000000",
    deposit: "0x3d01b8020000",
    proxy:
      "0x2a0000f65f3cade8f68e8f34c6266b0d37e58a754059ca96816e964f98e17c79505073002800083d003e0b01903f03f65f3cade8f68e8f34c6266b0d37e58a754059ca96816e964f98e17c79505073030001640000003d01b8020000",
  },
  {
    mode: "vote",
    track: 11,
    rank: 1,
    index: 703,
    block: "0xc11aadc1d43023cf362334b1318f66b21ea4b64e2c537c0a896c97669e3926c1",
    member:
      "0x0c9b3e6a2fd9858cb1b14ebd3187f4418b40d7a1696e9562fd5db42e1343931e",
    owner: "0xe287c7494655d636a846f5c3347ad2cb3c462a8d46e0832be70fcc0ab54ee62d",
    origin: "0x3e09",
    originName: "RetainAt1Dan",
    proxy:
      "0x2a0000e287c7494655d636a846f5c3347ad2cb3c462a8d46e0832be70fcc0ab54ee62d003c04bf02000001",
  },
] as const

test.each(cases)(
  "the offline retention target prepares $mode on track $track",
  async (sample) => {
    const lookup = getLookupFn(
      unifyMetadata(decAnyMetadata(await collectives.getMetadata())),
    )
    const builder = getDynamicBuilder(lookup)
    const address = (id: Hex) => AccountId().dec(fromHex(id))
    const encode = (pallet: string, call: string, input: unknown) => {
      const { location, codec } = builder.buildCall(pallet, call)
      return toHex(Buffer.concat([Uint8Array.from(location), codec.enc(input)]))
    }
    if (lookup.call == null)
      throw new Error("Collectives call metadata is unavailable")
    const runtimeCall = builder.buildDefinition(lookup.call)
    const proposal = {
      genesis: collectivesGenesis,
      track: sample.track,
      origin: sample.origin,
      enactment: { kind: "after", blocks: 100 },
      call: encode("FellowshipCore", "approve", {
        who: address(sample.member),
        at_rank: sample.rank,
      }),
    } as const
    const view: GovernanceView = {
      genesis: collectivesGenesis,
      blockHash: sample.block,
      async *pages() {
        if (sample.mode === "vote")
          yield {
            kind: "ongoing",
            rows: [
              {
                ...proposal,
                index: sample.index,
                call: { kind: "inline", bytes: proposal.call },
              },
            ],
          }
        yield { kind: "complete", blockHash: sample.block }
      },
      async poll() {
        return {
          kind: "ongoing",
          vote: null,
          votable: true,
          needsDecisionDeposit: false,
        }
      },
      async preimage() {
        throw new Error("The fixture uses inline calls")
      },
    }
    const fixture = monitorReplayFixture()
    const result = { ...fixture.result, observedAt: Date.now() }
    const config = validateConfig(
      {
        dryRun: false,
        chains: [
          {
            genesis: result.genesis,
            label: "Source",
            rpc: "ws://fixture",
            monitor: {
              invariants: [
                {
                  module: "fixture.ts",
                  checks: [{ id: result.checkId, category: "accounting" }],
                },
              ],
            },
          },
          {
            genesis: collectivesGenesis,
            label: "Fixture target",
            rpc: "ws://fixture",
            governance: {
              track: sample.track,
              allowProposal: true,
              allowVote: true,
              proxyFor: sample.owner,
              signer: { secretEnv: "FIXTURE_ONLY" },
            },
          },
        ],
        rules: [
          {
            id: "fixture",
            sourceGenesis: result.genesis,
            checkId: result.checkId,
            status: "error",
            actions: [
              {
                kind: "pause",
                targetGenesis: collectivesGenesis,
                proposal: { id: "fixture" },
                propose: sample.mode === "submit",
                vote: "aye",
              },
            ],
          },
        ],
      },
      ".",
    )
    const core = openCoreDatabase(":memory:")
    const session = new MonitorReadiness(result.genesis, 5000, 5000)
    const sent: Hex[] = []
    const encoded: Hex[] = []
    const proxy = (call: Hex, owner: Hex) =>
      encode("Proxy", "proxy", {
        real: { type: "Id", value: address(owner) },
        call: runtimeCall.dec(fromHex(call)),
      })
    const target: VerifiedTarget = {
      genesis: collectivesGenesis,
      async inspect() {
        return {
          proposal,
          best: view,
          finalized: view,
          submission: "inline",
          current: () => true,
        }
      },
      async prepareCall(request, owner, block) {
        expect(block).toBe(sample.block)
        expect(owner.proxyFor).toBe(sample.owner)
        const { operation } = request
        let call: Hex
        if (operation.kind === "vote" && sample.mode === "vote") {
          expect(operation.index).toBe(sample.index)
          call = encode("FellowshipCollective", "vote", {
            poll: operation.index,
            aye: operation.vote === "aye",
          })
        } else if (operation.kind === "submit" && sample.mode === "submit") {
          expect(operation).toMatchObject({
            track: sample.track,
            origin: sample.origin,
            enactment: proposal.enactment,
            callHash: callIdentity(proposal.call).hash,
          })
          const submit = encode("FellowshipReferenda", "submit", {
            proposal_origin: {
              type: "FellowshipOrigins",
              value: { type: sample.originName },
            },
            proposal: { type: "Inline", value: fromHex(proposal.call) },
            enactment_moment: { type: "After", value: 100 },
          })
          const deposit = encode(
            "FellowshipReferenda",
            "place_decision_deposit",
            { index: sample.index },
          )
          expect(submit).toBe(sample.submitted)
          expect(deposit).toBe(sample.deposit)
          // The recorded fixture already supplies an index. This batch is never used by a live adapter.
          call = encode("Utility", "batch", {
            calls: [submit, deposit].map((bytes) =>
              runtimeCall.dec(fromHex(bytes)),
            ),
          })
        } else throw new Error("Unexpected fixture operation")
        const callData = proxy(call, sample.owner)
        encoded.push(callData)
        return { callData, extrinsicVersion: 4 }
      },
      signing: {
        delegate: fixture.result.genesis,
        async prepare(call) {
          return {
            evidence: {
              runtime: view.blockHash,
              nonce: 0,
              birth: 1,
              death: 64,
              finalizedBeforeBroadcast: { hash: view.blockHash, number: 2 },
            },
            current: () => true,
            async sign() {
              // A stub signature marker keeps the simulated bytes outside the runtime's extrinsic format.
              return `0x01${call.callData.slice(2)}`
            },
          }
        },
        async broadcast(bytes) {
          sent.push(bytes)
        },
      },
    }
    try {
      handleResult(core, config, result)
      session.observe(result)
      session.observe(fixture.ready)
      const work = readyPauseClaims(core, config, session, result.sequence)[0]
      if (!work) throw new Error("Missing ready fixture claim")
      const signal = AbortSignal.timeout(2000)
      if (sample.mode === "vote")
        await advancePause(core, config, session, work.claim, target, signal)
      await advancePause(core, config, session, work.claim, target, signal)
      expect(encoded).toHaveLength(1)
      if ("proxy" in sample) expect(encoded[0]).toBe(sample.proxy)
      expect(sent).toEqual(encoded.map<Hex>((call) => `0x01${call.slice(2)}`))
      expect(outstandingSubmissions(core)[0]?.signed.operation.kind).toBe(
        sample.mode,
      )
    } finally {
      core.close()
    }
  },
)
