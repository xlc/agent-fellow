import { once } from "node:events"
import { isAbsolute } from "node:path"
import { createMatrixAdapter } from "@beeper/chat-adapter-matrix"
import { Chat, ConsoleLogger } from "chat"
import {
  ClientEvent,
  HTTPError,
  MatrixClient,
  MatrixError,
  SyncState,
  safeGetRetryAfterMs,
} from "matrix-js-sdk"
import { matrixBaseUrl, matrixRoom } from "./destinations.ts"
import {
  acceptedMessage,
  type NotificationResult,
  rateLimited,
} from "./protocol.ts"
import { MatrixState } from "./state.ts"

const logger = new ConsoleLogger("silent")

type MatrixSettings = {
  baseUrl: string
  accessToken: string
  stateDirectory: string
}

// Wait for a server sync. PREPARED may only have restored cached room state.
async function waitForSync(client: MatrixClient) {
  const signal = AbortSignal.timeout(10_000)
  while (client.getSyncState() !== SyncState.Syncing) {
    const [state] = await once(client, ClientEvent.Sync, { signal })
    if (state === SyncState.Error || state === SyncState.Stopped)
      throw client.getSyncStateData()?.error ?? new Error("Sync stopped")
  }
}

export function matrixSettings(): MatrixSettings | undefined {
  const { MATRIX_BASE_URL, MATRIX_ACCESS_TOKEN, MATRIX_STATE_DIR } = process.env
  const baseUrl = MATRIX_BASE_URL ? matrixBaseUrl(MATRIX_BASE_URL) : undefined
  if (!baseUrl || !MATRIX_ACCESS_TOKEN) return
  if (!MATRIX_STATE_DIR || !isAbsolute(MATRIX_STATE_DIR)) return
  return {
    baseUrl,
    accessToken: MATRIX_ACCESS_TOKEN,
    stateDirectory: MATRIX_STATE_DIR,
  }
}

export function matrixFailure(
  error: unknown,
  posting = false,
): NotificationResult {
  if (error instanceof HTTPError && error.isRateLimitError())
    return rateLimited(safeGetRetryAfterMs(error, 0))
  if (
    error instanceof MatrixError &&
    [
      "M_UNKNOWN_TOKEN",
      "M_MISSING_TOKEN",
      "M_FORBIDDEN",
      "M_NOT_FOUND",
    ].includes(error.errcode ?? "")
  )
    return { status: "permanent" }
  return { status: posting ? "unknown" : "retryable" }
}

export async function openMatrix(
  { baseUrl, accessToken, stateDirectory }: MatrixSettings,
  rooms: string[],
  bind?: (
    chat: Chat,
    canUse: (room: string) => Promise<boolean>,
    botUserId: string,
  ) => void,
) {
  const deadline = AbortSignal.timeout(5000)
  // Keep the deadline active while the SDK reads the response body.
  const fetchIdentity = Object.assign(
    (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
      fetch(input, {
        ...init,
        signal: init?.signal
          ? AbortSignal.any([init.signal, deadline])
          : deadline,
      }),
    { preconnect: fetch.preconnect },
  )
  const auth = new MatrixClient({
    baseUrl,
    accessToken,
    fetchFn: fetchIdentity,
  })
  const { user_id: userId, device_id: deviceId } = await auth.whoami()
  if (!userId || !deviceId) return
  const state = new MatrixState(stateDirectory, baseUrl, userId, deviceId)
  let client: MatrixClient | undefined
  const adapter = createMatrixAdapter({
    baseURL: baseUrl,
    auth: { type: "accessToken", accessToken, userID: userId },
    deviceID: deviceId,
    roomAllowlist: rooms,
    commandPrefix: "!",
    logger,
    matrixSDKLogLevel: "error",
    e2ee: { useIndexedDB: true },
    createClient(options) {
      if (!options?.store) throw new Error("Matrix sync storage unavailable")
      client = new MatrixClient(options)
      return client
    },
  })
  const chat = new Chat({
    userName: "agent-fellow",
    adapters: { matrix: adapter },
    state,
    logger,
  })
  async function close() {
    await adapter.shutdown().catch(() => {})
    await chat.shutdown().catch(() => {})
  }
  async function canUse(room: string) {
    if (client?.getRoom(room)?.getMyMembership() !== "join") return false
    return !!(await client?.getCrypto()?.isEncryptionEnabledInRoom(room))
  }
  try {
    bind?.(chat, canUse, userId)
    await chat.initialize()
    if (!client) throw new Error("Matrix client unavailable")
    const session = client
    return {
      close,
      async send(room: string, text: string): Promise<NotificationResult> {
        let posting = false
        try {
          await waitForSync(session)
          if (!(await canUse(room))) return { status: "permanent" }
          posting = true
          const sent = await adapter.postChannelMessage(
            adapter.encodeThreadId({ roomID: room }),
            { raw: text },
          )
          return acceptedMessage(sent.id)
        } catch (error) {
          return matrixFailure(error, posting)
        }
      },
    }
  } catch (error) {
    await close()
    throw error
  }
}

export async function deliverMatrix(
  settings: MatrixSettings,
  destination: string,
  text: string,
): Promise<NotificationResult> {
  const room = matrixRoom(destination)
  if (!room) return { status: "permanent" }
  const session = await openMatrix(settings, [room])
  if (!session) return { status: "permanent" }
  try {
    return await session.send(room, text)
  } finally {
    await session.close()
  }
}
