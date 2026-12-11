import { polkadotCheck } from "../src/runtime/polkadot.ts"

export default polkadotCheck("account-consumer-references", ({ System }) => {
  const orphaned = System.Account.count(
    ({ providers, consumers }) => providers === 0 && consumers > 0,
  )
  return () => {
    const n = orphaned()
    if (n) return `${n} System accounts have consumers without a provider`
  }
})
