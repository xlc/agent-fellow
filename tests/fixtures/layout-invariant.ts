import { defineInvariant } from "../../src/invariants/definition.ts"
import { expect } from "../../src/invariants/expect.ts"

const marker = { childTrie: null, key: "0xf0" } as const
export default {
  layoutFixture: defineInvariant("error", {
    revision: "1",
    declare({ installed }, codecs) {
      const entry = installed.specVersion === 1 ? "Items" : "Opaque"
      const codec = codecs.get(installed, "Fixture", entry)
      return {
        controls: { keys: [marker], mainTriePrefixes: [] },
        data: { keys: [], mainTriePrefixes: [codec.prefix()] },
        select({ storage }) {
          const migrating = storage
            .value({
              address: marker,
              codec: {
                identity: "migration-marker",
                decode: (value) => value[0] === 1,
              },
            })
            .get()
          const observation = { entry, phase: migrating ? "running" : "idle" }
          if (migrating)
            return {
              kind: "deferred",
              migrationId: "fixture-upgrade",
              reason: "Migration in progress",
              observation,
            }
          return {
            kind: "run",
            key: entry,
            observation,
            build({ storage, computed }) {
              const amount = storage.value({
                address: { childTrie: null, key: codec.key(4) },
                codec,
              })
              return computed("decoded fixture balance", () => {
                const value = amount.get()
                if (typeof value !== "number")
                  throw new Error("Missing fixture balance")
                return expect(value).toBeLessThan(65536, {
                  details: { value: String(value) },
                })
              })
            },
          }
        },
      }
    },
  }),
}
