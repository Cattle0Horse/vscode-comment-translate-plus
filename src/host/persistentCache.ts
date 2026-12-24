import { createHash } from "node:crypto"
import { existsSync, mkdirSync, statSync } from "node:fs"
import { dirname } from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { StatementSync } from "node:sqlite"

export interface PersistentCacheOptions {
  readonly enabled: boolean
  readonly maxEntries: number
  readonly maxBytes: number
}

export interface PersistentCacheSnapshot {
  readonly state: "disabled" | "ready" | "failed"
  readonly entries: number | undefined
  readonly bytes: number | undefined
  readonly maxEntries: number
  readonly maxBytes: number
  readonly directory: string
}

interface Change {
  readonly text: string | undefined
  readonly bytes: number
  readonly used: number
}

function digest(key: string): string {
  return createHash("sha256").update(key).digest("hex")
}

/** SQLite owns the persistent index; only uncommitted mutations stay in JavaScript. */
export class PersistentCache {
  private options: PersistentCacheOptions = { enabled: false, maxEntries: 100000, maxBytes: 20 * 1024 * 1024 }
  private readonly changes = new Map<string, Change>()
  private readonly touches = new Map<string, number>()
  private readonly reservations = new Map<string, number>()
  private database: DatabaseSync | undefined
  private select: StatementSync | undefined
  private upsert: StatementSync | undefined
  private erase: StatementSync | undefined
  private updateUsed: StatementSync | undefined
  private totals: StatementSync | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private clock = Date.now() * 1000
  private buffered = 0
  private closed = false
  private failed = false
  private warned = false

  constructor(
    private readonly path: string,
    private readonly warning: () => void
  ) {}

  snapshot(): PersistentCacheSnapshot {
    let entries: number | undefined
    let bytes: number | undefined
    let reader: DatabaseSync | undefined
    try {
      if (!this.database && statSync(this.path, { throwIfNoEntry: false })) reader = new DatabaseSync(this.path, { readOnly: true, timeout: 250 })
      const database = this.database ?? reader
      if (database) {
        let totals: Record<string, unknown> | undefined
        if (this.totals && database === this.database) {
          totals = this.totals.get() as Record<string, unknown> | undefined
        } else {
          try {
            totals = database.prepare("SELECT count, bytes FROM stats WHERE id = 1").get() as Record<string, unknown> | undefined
          } catch {
            // Fall back to scanning when inspecting an older read-only database without stats.
            totals = database.prepare("SELECT COUNT(*) AS count, COALESCE(SUM(bytes), 0) AS bytes FROM translations").get() as Record<string, unknown> | undefined
          }
        }
        entries = totals ? Number(totals.count) : 0
        bytes = totals ? Number(totals.bytes) : 0
      } else {
        entries = 0
        bytes = 0
      }
    } catch {
      // Statistics must not change storage state or report unreadable data as empty.
    } finally {
      reader?.close()
    }
    return {
      state: this.failed ? "failed" : this.options.enabled ? "ready" : "disabled",
      entries,
      bytes,
      maxEntries: this.options.maxEntries,
      maxBytes: this.options.maxBytes,
      directory: dirname(this.path)
    }
  }

  async configure(options: PersistentCacheOptions): Promise<void> {
    if (this.closed) return
    this.cancelTimer()
    try {
      if (!options.enabled) this.write(false)
      this.options = options
      this.failed = false
      if (!options.enabled) {
        this.clearPending()
        this.release()
        return
      }
      this.open(true)
      this.write(true)
    } catch {
      this.options = options
      this.fail()
    }
  }

  async clear(): Promise<void> {
    if (this.closed) throw Error("持久化缓存已关闭。")
    this.cancelTimer()
    this.clearPending()
    try {
      // Delete records through SQLite so other connections see the same database.
      this.open(false)?.exec("DELETE FROM translations; PRAGMA wal_checkpoint(TRUNCATE)")
    } finally {
      if (!this.options.enabled) this.release()
    }
  }

  async get(key: string): Promise<string | undefined> {
    if (!this.active) return
    const hash = digest(key)
    const pending = this.changes.get(hash)
    if (pending) {
      this.touch(key)
      return pending.text
    }
    try {
      const row = this.select!.get(hash)
      if (!row) return
      if (typeof row.text !== "string" || row.bytes !== Buffer.byteLength(row.text, "utf8") + 64) {
        this.remove(key)
        return
      }
      this.touch(key)
      return row.text
    } catch {
      this.fail()
      return undefined
    }
  }

  set(key: string, text: string, allowEviction = true): boolean | undefined {
    if (!this.active) return
    const bytes = Buffer.byteLength(text, "utf8") + 64
    const hash = digest(key)
    this.reservations.delete(hash)
    if (!allowEviction) {
      try {
        if (this.changes.size || this.touches.size) this.write(false)
        const database = this.database!
        database.exec("BEGIN IMMEDIATE")
        try {
          const totals = this.totals!.get()!
          const previous = this.select!.get(hash)
          const reserved = [...this.reservations.values()].reduce((sum, size) => sum + size, 0)
          if (
            Number(totals.count) + (previous ? 0 : 1) + this.reservations.size > this.options.maxEntries ||
            Number(totals.bytes) - Number(previous?.bytes ?? 0) + bytes + reserved > this.options.maxBytes
          ) {
            database.exec("ROLLBACK")
            return false
          }
          this.upsert!.run(hash, text, bytes, this.stamp())
          database.exec("COMMIT")
          return true
        } catch (error) {
          database.exec("ROLLBACK")
          throw error
        }
      } catch {
        this.fail()
        return false
      }
    }
    this.change(hash, bytes > this.options.maxBytes ? undefined : text, bytes)
    return true
  }

  reserve(units: readonly { readonly key: string; readonly text: string }[], allowEviction: boolean): "reserved" | "disabled" | "full" {
    if (!this.active) return "disabled"
    const additions = new Map(units.map((unit) => [digest(unit.key), Buffer.byteLength(unit.text, "utf8") * 2 + 64]))
    try {
      if (!allowEviction) {
        // Commit buffered foreground writes before measuring; they retain their normal LRU policy.
        this.write(false)
        const totals = this.totals!.get()!
        let entries = Number(totals.count)
        let bytes = Number(totals.bytes)
        for (const [hash, size] of this.reservations) {
          if (additions.has(hash)) continue
          entries++
          bytes += size
        }
        for (const [hash, size] of additions) {
          const previous = this.select!.get(hash)
          if (!previous) entries++
          bytes += Math.max(0, size - Number(previous?.bytes ?? 0))
        }
        if (entries > this.options.maxEntries || bytes > this.options.maxBytes) return "full"
      }
      for (const [hash, size] of additions) this.reservations.set(hash, size)
      return "reserved"
    } catch {
      this.fail()
      return "full"
    }
  }

  releaseReservation(key: string): void {
    this.reservations.delete(digest(key))
  }

  remove(key: string): void {
    if (this.active) this.change(digest(key), undefined, 0)
  }

  touch(key: string): void {
    if (!this.active) return
    this.touches.set(digest(key), this.stamp())
    this.schedule()
  }

  async flush(): Promise<void> {
    this.cancelTimer()
    try {
      this.write(false)
    } catch {
      this.fail()
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    await this.flush()
    this.release()
    this.clearPending()
  }

  private get active(): boolean {
    return this.options.enabled && !this.closed && !this.failed && this.database !== undefined
  }

  private stamp(): number {
    this.clock = Math.max(this.clock + 1, Date.now() * 1000)
    return this.clock
  }

  private change(hash: string, text: string | undefined, bytes: number): void {
    this.buffered -= this.changes.get(hash)?.bytes ?? 0
    this.touches.delete(hash)
    const change = { text, bytes: text === undefined ? 0 : bytes, used: this.stamp() }
    this.changes.set(hash, change)
    this.buffered += change.bytes
    this.schedule()
    if (this.buffered >= 256 * 1024) void this.flush()
  }

  private schedule(): void {
    if (this.timer !== undefined || !this.active) return
    this.timer = setTimeout(() => void this.flush(), 2000)
  }

  private cancelTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
  }

  private open(create: boolean): DatabaseSync | undefined {
    if (this.database) return this.database
    if (!create && !existsSync(this.path)) return undefined
    mkdirSync(dirname(this.path), { recursive: true })
    const database = new DatabaseSync(this.path, { timeout: 250 })
    this.database = database
    database.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS translations (
        key TEXT PRIMARY KEY NOT NULL,
        text TEXT NOT NULL,
        bytes INTEGER NOT NULL CHECK(bytes >= 64),
        used INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS translations_used ON translations(used, key);
      CREATE TABLE IF NOT EXISTS stats (
        id INTEGER PRIMARY KEY CHECK(id = 1),
        count INTEGER NOT NULL,
        bytes INTEGER NOT NULL
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS translations_stats_insert AFTER INSERT ON translations BEGIN
        UPDATE stats SET count = count + 1, bytes = bytes + NEW.bytes WHERE id = 1;
      END;
      CREATE TRIGGER IF NOT EXISTS translations_stats_delete AFTER DELETE ON translations BEGIN
        UPDATE stats SET count = count - 1, bytes = bytes - OLD.bytes WHERE id = 1;
      END;
      CREATE TRIGGER IF NOT EXISTS translations_stats_update AFTER UPDATE OF bytes ON translations BEGIN
        UPDATE stats SET bytes = bytes - OLD.bytes + NEW.bytes WHERE id = 1;
      END;
    `)
    if (!database.prepare("SELECT 1 FROM stats WHERE id = 1").get()) {
      database.exec("BEGIN IMMEDIATE")
      try {
        database.exec("INSERT OR IGNORE INTO stats (id, count, bytes) SELECT 1, COUNT(*), COALESCE(SUM(bytes), 0) FROM translations")
        database.exec("COMMIT")
      } catch (error) {
        database.exec("ROLLBACK")
        throw error
      }
    }
    this.select = database.prepare("SELECT text, bytes FROM translations WHERE key = ?")
    this.upsert = database.prepare("INSERT INTO translations VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET text = excluded.text, bytes = excluded.bytes, used = excluded.used")
    this.erase = database.prepare("DELETE FROM translations WHERE key = ?")
    this.updateUsed = database.prepare("UPDATE translations SET used = MAX(used, ?) WHERE key = ?")
    this.totals = database.prepare("SELECT count, bytes FROM stats WHERE id = 1")
    return database
  }

  private write(checkCapacity = false): void {
    if (!this.database || !this.options.enabled || this.failed) return
    const hasChanges = this.changes.size > 0
    if (!hasChanges && !this.touches.size && !checkCapacity) return
    const database = this.database
    database.exec("BEGIN IMMEDIATE")
    try {
      for (const [hash, change] of this.changes) {
        if (change.text === undefined) this.erase!.run(hash)
        else this.upsert!.run(hash, change.text, change.bytes, change.used)
      }
      for (const [hash, used] of this.touches) this.updateUsed!.run(used, hash)
      if (hasChanges || checkCapacity) {
        const totals = this.totals!.get()!
        let count = Number(totals.count)
        let bytes = Number(totals.bytes)
        if (count > this.options.maxEntries || bytes > this.options.maxBytes) {
          for (const row of database.prepare("SELECT key, bytes FROM translations ORDER BY used, key").iterate()) {
            if (count <= Math.floor(this.options.maxEntries * 0.8) && bytes <= Math.floor(this.options.maxBytes * 0.8)) break
            this.erase!.run(row.key!)
            count--
            bytes -= Number(row.bytes)
          }
        }
      }
      database.exec("COMMIT")
      this.clearPending()
    } catch (error) {
      database.exec("ROLLBACK")
      throw error
    }
  }

  private release(): void {
    this.reservations.clear()
    this.select = undefined
    this.upsert = undefined
    this.erase = undefined
    this.updateUsed = undefined
    this.totals = undefined
    this.database?.close()
    this.database = undefined
  }

  private clearPending(): void {
    this.changes.clear()
    this.touches.clear()
    this.buffered = 0
  }

  private fail(): void {
    this.failed = true
    this.cancelTimer()
    this.clearPending()
    this.release()
    if (this.warned) return
    this.warned = true
    this.warning()
  }
}
