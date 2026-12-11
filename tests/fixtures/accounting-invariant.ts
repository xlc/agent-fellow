import { defineInvariant } from "../../src/invariants/definition.ts"
import { expect } from "../../src/invariants/expect.ts"
import { accounts } from "../reactive/fixture.ts"

export default [
  defineInvariant({
    id: "fixture-accounting",
    revision: "1",
    message: "Fixture account total exceeds its limit",
    level: "error",
    declare: () => ({
      controls: { keys: [], mainTriePrefixes: [] },
      data: { keys: [], mainTriePrefixes: [accounts.prefix] },
      select: () => ({
        kind: "run",
        key: "fixture-byte-layout",
        build({ storage, computed }) {
          // Overlay keys are one byte after the prefix and values are single unsigned bytes.
          const entries = storage.map({
            ...accounts,
            encode: (id: number) =>
              `0xaa${id.toString(16).padStart(2, "0")}` as const,
          })
          const total = entries.sum("account total", BigInt)
          return computed("accounting result", () => {
            const value = total.get()
            return expect(value).toBeLessThan(257n, {
              details: { total: String(value) },
            })
          })
        },
      }),
    }),
  }),
]
