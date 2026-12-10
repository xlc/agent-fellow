import type { CommandEvent } from "./commands.ts"
import type { NotificationResult } from "./protocol.ts"

export const matrixUnavailableExitCode = 78

export type MatrixRequest =
  | { kind: "send"; attemptId: string; room: string; text: string }
  | { kind: "reply"; room: string; text: string }

export type MatrixResponse =
  | { kind: "ready" }
  | { kind: "receipt"; attemptId: string; result: NotificationResult }
  | { kind: "command"; event: CommandEvent }
