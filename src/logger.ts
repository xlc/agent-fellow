import { stderr } from "node:process"
import pino, { type DestinationStream } from "pino"

const secretFields = [
  "rpc",
  "endpoint",
  "url",
  "env",
  "credentials",
  "config",
  "settings",
  "details",
  "args",
  "signer",
  "secret",
  "token",
  "password",
  "authorization",
  "payload",
  "rawFrame",
  "err",
]

export function createLogger(destination: DestinationStream = stderr) {
  return pino(
    {
      redact: {
        paths: secretFields.flatMap((field) => [
          field,
          `*.${field}`,
          `*.*.${field}`,
        ]),
        remove: true,
      },
    },
    destination,
  )
}
