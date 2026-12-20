import { createClient } from "@polkadot-api/substrate-client"

export function rpcFixture(
  reply: (method: string, params: unknown[]) => unknown,
) {
  const client = createClient((receive) => ({
    send({ id, method, params }) {
      if (id === undefined) return
      const result = reply(method, params ?? [])
      queueMicrotask(() => receive({ jsonrpc: "2.0", id, result }))
    },
    disconnect() {},
  }))
  return { client, [Symbol.dispose]: () => client.destroy() }
}

// Fellowship retention referendum at Collectives block 10,290,584.
export const retention = {
  block: "0x124cf95ba231b8ccdfc3f00f14ab18fa7ebfb18b0f4ca2247c290c1819bd0749",
  index: 703,
  track: 11,
  origin: "0x3e09",
  enactment: { kind: "after", blocks: 100 },
  call: "0x3f030c9b3e6a2fd9858cb1b14ebd3187f4418b40d7a1696e9562fd5db42e1343931e0100",
} as const

export const voter = "1682A5hxfiS1Kn1jrUnMYv14T9EuEnsgnBbujGfYbeEbSK3w"
