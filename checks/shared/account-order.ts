import { AccountId } from "@polkadot-api/substrate-bindings"

const accountId = AccountId()

export function accountsAreOrdered(
  accounts: readonly string[],
  allowEqual = false,
) {
  const limit = allowEqual ? 0 : -1
  let previous: Uint8Array | undefined
  for (const address of accounts) {
    const current = accountId.enc(address)
    if (previous && Buffer.compare(previous, current) > limit) return false
    previous = current
  }
  return true
}
