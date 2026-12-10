import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { mkdirSync } from "node:fs"
import { join, sep } from "node:path"
import { MemoryStateAdapter } from "@chat-adapter/state-memory"
import installIndexedDB from "indexeddbshim"

// Each notifier invocation owns exactly one Matrix device. The adapter uses
// get/set/delete for its sync store. Rust crypto owns its IndexedDB files.
export class MatrixState extends MemoryStateAdapter {
  private readonly db: Database

  constructor(root: string, baseUrl: string, userId: string, deviceId: string) {
    super()
    const scope = createHash("sha256")
      .update(JSON.stringify([baseUrl, userId, deviceId]))
      .digest("hex")
    const dir = join(root, scope)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    this.db = new Database(join(dir, "adapter.sqlite"), { strict: true })
    try {
      // Exclusive locking mode retains the OS lock between committed writes.
      this.db.exec(`PRAGMA busy_timeout=0;
        PRAGMA locking_mode=EXCLUSIVE;
        BEGIN EXCLUSIVE;
        CREATE TABLE IF NOT EXISTS entries(key TEXT PRIMARY KEY, value TEXT NOT NULL, expires INTEGER);
        DELETE FROM entries WHERE expires <= unixepoch('subsec') * 1000;
        COMMIT;`)
      const globals = installIndexedDB(globalThis, {
        // This isolated process selects the origin via the device directory.
        checkOrigin: false,
        databaseBasePath: dir + sep,
        sysDatabaseBasePath: dir + sep,
      })
      if (typeof globals.indexedDB?.open !== "function")
        throw new Error("Matrix encryption storage unavailable")
      // Keep a strong reference until the one-shot notifier exits.
      process.once("exit", () => this.db.close())
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  override async get<T>(key: string): Promise<T | null> {
    const row = this.db
      .query<{ value: string }, [string, number]>(
        "SELECT value FROM entries WHERE key=? AND (expires IS NULL OR expires>?)",
      )
      .get(key, Date.now())
    return row ? JSON.parse(row.value) : null
  }

  override async set<T>(key: string, value: T, ttlMs?: number) {
    this.db
      .query("INSERT OR REPLACE INTO entries VALUES(?,?,?)")
      .run(key, JSON.stringify(value), ttlMs ? Date.now() + ttlMs : null)
  }

  override async setIfNotExists(key: string, value: unknown, ttlMs?: number) {
    const now = Date.now()
    return (
      this.db
        .query(`INSERT INTO entries VALUES(?,?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value, expires=excluded.expires
      WHERE entries.expires<=?`)
        .run(key, JSON.stringify(value), ttlMs ? now + ttlMs : null, now)
        .changes === 1
    )
  }

  override async delete(key: string) {
    this.db.query("DELETE FROM entries WHERE key=?").run(key)
  }
}
