import { appendFile, mkdir } from "node:fs/promises"
import { dirname } from "node:path"
import { randomUUID } from "node:crypto"
import { redact, redactionTokens } from "./logging.ts"
import { sensitiveValues } from "../documents/secrets.ts"

interface LogTarget {
  readonly path: string
  failed: boolean
  dropped: number
}

interface QueuedEntry {
  readonly target: LogTarget
  readonly entry: string
  readonly bytes: number
  readonly texts: readonly string[]
  readonly secrets: readonly string[]
}

const maxQueuedEntries = 2000
const maxQueuedBytes = 16 * 1024 * 1024
const maxBatchEntries = 64

/** Serializes batched appends, bounds queued memory, and keeps entries bound to their original file. */
export class FileLog {
  private target: LogTarget | undefined
  private readonly queue: QueuedEntry[] = []
  private readonly createdDirs = new Set<string>()
  private queuedBytes = 0
  private draining: Promise<void> | undefined
  private readonly sessionId = randomUUID()

  constructor(private readonly reportFailure: () => void) {}

  get path(): string | undefined {
    return this.target?.path
  }

  get enabled(): boolean {
    return this.target !== undefined && !this.target.failed
  }

  configure(path: string | undefined): void {
    if (path === this.path) return
    this.target = path ? { path, failed: false, dropped: 0 } : undefined
    if (path) this.record({ kind: "log-start" })
  }

  record(event: object, secrets: readonly string[] = []): void {
    const target = this.target
    if (!target || target.failed) return
    const texts = new Set<string>()
    const entry = JSON.stringify({ timestamp: new Date().toISOString(), sessionId: this.sessionId, ...event }, (_key, value: unknown) => {
      if (typeof value === "string" && value) texts.add(value)
      return value
    })
    const bytes = Buffer.byteLength(entry, "utf8")
    if (this.queue.length >= maxQueuedEntries || this.queuedBytes + bytes > maxQueuedBytes) {
      target.dropped++
      return
    }
    this.queue.push({ target, entry, bytes, texts: [...texts], secrets })
    this.queuedBytes += bytes
    this.draining ??= this.drain().finally(() => {
      this.draining = undefined
      if (this.queue.length) {
        this.draining = this.drain().finally(() => {
          this.draining = undefined
        })
      }
    })
  }

  private async drain(): Promise<void> {
    while (this.queue.length) {
      const target = this.queue[0].target
      const batch: QueuedEntry[] = []
      while (this.queue.length && this.queue[0].target === target && batch.length < maxBatchEntries) {
        const item = this.queue.shift()!
        this.queuedBytes -= item.bytes
        batch.push(item)
      }
      if (target.failed) continue
      const dir = dirname(target.path)
      try {
        const lines: string[] = []
        if (target.dropped > 0) {
          const count = target.dropped
          target.dropped = 0
          lines.push(JSON.stringify({ timestamp: new Date().toISOString(), sessionId: this.sessionId, kind: "log-dropped", count }))
        }
        const batchTexts = new Set<string>()
        const batchSecrets = new Set<string>()
        for (const item of batch) {
          for (const text of item.texts) batchTexts.add(text)
          for (const secret of item.secrets) if (secret) batchSecrets.add(secret)
        }
        const tokens = redactionTokens(await sensitiveValues([...batchTexts], [...batchSecrets]))
        for (const item of batch) {
          if (!tokens.length) lines.push(item.entry)
          else lines.push(JSON.stringify(JSON.parse(item.entry, (_key, value: unknown) => (typeof value === "string" ? redact(value, tokens) : value))))
        }
        if (!this.createdDirs.has(dir)) {
          await mkdir(dir, { recursive: true })
          this.createdDirs.add(dir)
        }
        await appendFile(target.path, lines.join("\n") + "\n", "utf8")
      } catch {
        this.createdDirs.delete(dir)
        target.failed = true
        this.reportFailure()
      }
    }
  }

  async close(): Promise<void> {
    this.target = undefined
    while (this.draining) await this.draining
  }
}
