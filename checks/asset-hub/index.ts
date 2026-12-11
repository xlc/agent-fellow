import { accountChecks } from "../shared/account-checks.ts"
import {
  disabledValidatorBounds,
  disabledValidatorOrder,
} from "../shared/disabled-validators.ts"
import { assetSufficientAccounts } from "./asset-sufficient-accounts.ts"
import { migrationHealth, migrationProgressCheck } from "./migration-health.ts"

export default [
  ...accountChecks,
  disabledValidatorBounds,
  disabledValidatorOrder,
  assetSufficientAccounts,
  migrationHealth,
  migrationProgressCheck,
]
