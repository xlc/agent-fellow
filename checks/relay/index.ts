import { accountChecks } from "../shared/account-checks.ts"
import {
  disabledValidatorBounds,
  disabledValidatorOrder,
} from "../shared/disabled-validators.ts"

export default [
  ...accountChecks,
  disabledValidatorBounds,
  disabledValidatorOrder,
]
