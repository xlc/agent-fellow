import type { Hex } from "../../src/chain/source.ts"
import type {
  InvariantDefinition,
  InvariantGroup,
} from "../../src/invariants/definition.ts"
import * as disabledValidators from "./disabled-validators.ts"
import { parachainMessageQueue, relayMessageQueue } from "./message-queue.ts"
import * as migrations from "./migration-health.ts"
import * as blockProduction from "./parachain-block-production.ts"
import * as parachainConsensus from "./parachain-consensus.ts"
import * as parachainForwarding from "./parachain-forwarding.ts"
import * as parachainMessaging from "./parachain-messaging.ts"
import * as preimage from "./preimage.ts"
import * as proxyAndMultisig from "./proxy-and-multisig.ts"
import { parachainSessionKeys, relaySessionKeys } from "./session-keys.ts"
import * as system from "./system.ts"
import { totalIssuance } from "./total-issuance.ts"
import {
  parachainXcm,
  relayXcm,
  xcmAuthorizedAliases,
  xcmBridgeFeeFactor,
} from "./xcm.ts"

export function checksFor(genesis: Hex, ...local: InvariantGroup[]) {
  const modules: InvariantGroup[] = [
    system,
    { totalIssuance },
    disabledValidators,
    migrations,
    parachainConsensus,
    blockProduction,
    parachainForwarding,
    parachainMessaging,
    { messageQueueIntegrity: parachainMessageQueue },
    { messageQueueIntegrity: relayMessageQueue },
    preimage,
    proxyAndMultisig,
    { sessionKeyOwnership: parachainSessionKeys },
    { sessionKeyOwnership: relaySessionKeys },
    parachainXcm,
    relayXcm,
    { xcmAuthorizedAliases, xcmBridgeFeeFactor },
    ...local,
  ]
  const checks = new Map<string, InvariantDefinition>()
  for (const module of modules) {
    for (const [name, check] of Object.entries(module)) {
      if (check.chains && !check.chains.includes(genesis)) continue
      if (checks.has(name))
        throw new Error(`Duplicate check export ${name} for chain ${genesis}`)
      checks.set(name, check)
    }
  }
  return Object.fromEntries(checks)
}
