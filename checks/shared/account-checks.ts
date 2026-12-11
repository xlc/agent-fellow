import {
  accountConsumerReferences,
  accountExistenceReferences,
} from "./system.ts"
import { totalIssuance } from "./total-issuance.ts"

export const accountChecks = [
  accountExistenceReferences,
  accountConsumerReferences,
  totalIssuance,
] as const
