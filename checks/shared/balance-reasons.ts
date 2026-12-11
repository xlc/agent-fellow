import { isDeepStrictEqual } from "node:util"
import type {
  assetHub,
  collectives,
  coretime,
  people,
  relay,
} from "../../.papi/descriptors/dist/index.js"
import {
  assetHubGenesis,
  relayGenesis,
} from "../../src/chain/polkadot-genesis.ts"
import type { Hex } from "../../src/chain/source.ts"
import type { InvariantGroup } from "../../src/invariants/definition.ts"
import { expect } from "../../src/invariants/expect.ts"
import { storageFor } from "../../src/invariants/papi-storage.ts"
import { frameProfile } from "./frame-check.ts"

type PolkadotDescriptor =
  | typeof assetHub
  | typeof collectives
  | typeof coretime
  | typeof people
  | typeof relay

export function hasRepeatedReasons(
  records: readonly { id?: unknown; amount: bigint }[],
) {
  const seen: unknown[] = []
  for (const { id } of records) {
    if (seen.some((previous) => isDeepStrictEqual(previous, id))) return true
    seen.push(id)
  }
  return false
}

export async function balanceReasonChecks(
  descriptor: PolkadotDescriptor,
  genesis: Hex,
): Promise<InvariantGroup> {
  const check = (await storageFor(descriptor)).checks({
    ...frameProfile,
    chains: [genesis],
  })
  const balanceHoldReasons = check("error", ({ Balances }) => {
    const failures = Balances.Holds.count(hasRepeatedReasons)
    return () => expect(failures()).toEqual(0n)
  })
  if (genesis !== relayGenesis && genesis !== assetHubGenesis)
    return { balanceHoldReasons }
  const balanceFreezeReasons = check("error", ({ Balances }) => {
    const failures = Balances.Freezes.count(hasRepeatedReasons)
    return () => expect(failures()).toEqual(0n)
  })
  return { balanceHoldReasons, balanceFreezeReasons }
}
