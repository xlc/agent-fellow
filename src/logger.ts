import { stderr } from "node:process"
import pino, { type DestinationStream } from "pino"

const observers = new Set<(line: string) => void>()
const local: DestinationStream = {
  write(line) {
    stderr.write(line)
    for (const observer of observers) observer(line)
  },
}

export function observeCoreLogs(observer: (line: string) => void) {
  observers.add(observer)
  return () => {
    observers.delete(observer)
  }
}

export function createLogger(destination: DestinationStream = local) {
  return pino({}, destination)
}
