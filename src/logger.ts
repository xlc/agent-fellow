import { stderr } from "node:process"
import pino, { type DestinationStream } from "pino"

export function createLogger(destination: DestinationStream = stderr) {
  return pino({}, destination)
}
