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
import type { NotificationResult } from "./protocol.ts"
import { MatrixState } from "./state.ts"

const logger = new ConsoleLogger("silent")

// Wait for a server sync. PREPARED may only have restored cached room state.
async function waitForSync(client: MatrixClient) {
  const signal = AbortSignal.timeout(10_000)
  while (client.getSyncState() !== SyncState.Syncing) {
    const [state] = await once(client, ClientEvent.Sync, { signal })
    if (state === SyncState.Error || state === SyncState.Stopped)
      throw client.getSyncStateData()?.error ?? new Error("Sync stopped")
  }
}

export async function deliverMatrix(
  room: string,
  text: string,
): Promise<NotificationResult> {
  const { MATRIX_BASE_URL, MATRIX_ACCESS_TOKEN, MATRIX_STATE_DIR } = process.env
  const url = MATRIX_BASE_URL ? URL.parse(MATRIX_BASE_URL) : null
  const local =
    url && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  if (
    !url ||
    !(url.protocol === "https:" || (url.protocol === "http:" && local))
  )
    return { status: "permanent" }
  if (url.username || url.password || url.search || url.hash)
    return { status: "permanent" }
  if (
    !MATRIX_ACCESS_TOKEN ||
    !MATRIX_STATE_DIR ||
    !isAbsolute(MATRIX_STATE_DIR)
  )
    return { status: "permanent" }
  if (!/^![^\s/]+$/.test(room)) return { status: "permanent" }

  let adapter: ReturnType<typeof createMatrixAdapter> | undefined
  let chat: Chat | undefined
  let posting = false
  try {
    const baseUrl = url.href.replace(/\/+$/, "")
    const auth = new MatrixClient({ baseUrl, accessToken: MATRIX_ACCESS_TOKEN })
    const { user_id: userId, device_id: deviceId } = await auth.whoami()
    if (!userId || !deviceId) return { status: "permanent" }
    const state = new MatrixState(MATRIX_STATE_DIR, baseUrl, userId, deviceId)
    let client: MatrixClient | undefined
    adapter = createMatrixAdapter({
      baseURL: baseUrl,
      auth: {
        type: "accessToken",
        accessToken: MATRIX_ACCESS_TOKEN,
        userID: userId,
      },
      deviceID: deviceId,
      roomAllowlist: [room],
      logger,
      matrixSDKLogLevel: "error",
      e2ee: { useIndexedDB: true },
      createClient(options) {
        if (!options?.store) throw new Error("Matrix sync storage unavailable")
        client = new MatrixClient(options)
        return client
      },
    })
    chat = new Chat({
      userName: "agent-fellow",
      adapters: { matrix: adapter },
      state,
      logger,
    })
    await chat.initialize()
    if (!client) throw new Error("Matrix client unavailable")
    await waitForSync(client)
    if (client.getRoom(room)?.getMyMembership() !== "join")
      return { status: "permanent" }
    if (!(await client.getCrypto()?.isEncryptionEnabledInRoom(room)))
      return { status: "permanent" }
    posting = true
    const sent = await adapter.postChannelMessage(
      adapter.encodeThreadId({ roomID: room }),
      { raw: text },
    )
    return sent.id
      ? { status: "delivered", receipt: { messageId: sent.id } }
      : { status: "unknown" }
  } catch (error) {
    if (error instanceof HTTPError && error.isRateLimitError()) {
      const delay = safeGetRetryAfterMs(error, 0)
      return Number.isSafeInteger(delay) && delay > 0
        ? { status: "retryable", retryAfterMs: delay }
        : { status: "retryable" }
    }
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
  } finally {
    await adapter?.shutdown().catch(() => {})
    await chat?.shutdown().catch(() => {})
  }
}
