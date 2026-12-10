import { defineInvariant } from "../src/invariants/definition.ts"
import { accounts } from "../tests/reactive/fixture.ts"
export const timing = { decodeMs: 0, projectionMs: 0 }
export default defineInvariant({
  id: "sum",
  revision: "1",
  declare: () => ({
    controls: { keys: [], mainTriePrefixes: [] },
    data: { keys: [], mainTriePrefixes: ["0xaa"] },
    select: () => ({
      kind: "run",
      key: "byte-accounts",
      build({ storage, computed }) {
        const values = storage.map({
          ...accounts,
          codec: {
            ...accounts.codec,
            decode(raw) {
              const start = performance.now()
              const value = accounts.codec.decode(raw)
              timing.decodeMs += performance.now() - start
              return value
            },
          },
        })
        const sum = values.sum("account total", (value) => {
          const start = performance.now()
          const contribution = BigInt(value)
          timing.projectionMs += performance.now() - start
          return contribution
        })
        return computed("result", () => ({
          kind: "evaluated",
          status: "ok",
          message: String(sum.get()),
        }))
      },
    }),
  }),
})
