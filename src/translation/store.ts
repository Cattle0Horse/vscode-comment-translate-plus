import { finalizeTranslation, validateTranslations } from "./results.ts"
import { validateTranslation } from "../documents/validation.ts"
import { unchangedUnitRanges, unitContentKey } from "../documents/edits.ts"
import type { SourceEdit } from "../documents/edits.ts"
import type { PreparedInput, PersistentTranslations, TranslationInput, TranslationItem, TranslationValue } from "../model/translation.ts"
import { translationText } from "../model/translation.ts"
import type { TextUnit } from "../model/document.ts"
import { CacheCapacityFailure } from "../model/diagnostics.ts"
import type { CancellationReason } from "../model/diagnostics.ts"

interface RequestGroup {
  readonly controller: AbortController
  readonly units: Set<PendingUnit>
}

interface PendingUnit {
  readonly key: string
  readonly unit: PreparedInput["units"][number]
  readonly group: RequestGroup
  readonly interest: AbortController
  readonly consumers: Map<symbol, { accept(text: TranslationValue): void; priority(): number; readonly background: boolean; readonly resource?: string }>
  readonly promise: Promise<TranslationValue>
  readonly resolve: (text: TranslationValue) => void
  readonly reject: (error: unknown) => void
  value?: TranslationValue
  cacheable: boolean
  reservation?: "memory" | "persistent"
}

export type StoreAction = (
  input: PreparedInput,
  signal: AbortSignal,
  completed: (item: TranslationItem) => void,
  interests: ReadonlyMap<string, AbortSignal>,
  priority: (id: string) => number,
  admit: (ids: readonly string[]) => void
) => Promise<readonly TranslationItem[]>

export interface StoreTranslateOptions {
  readonly force?: boolean
  readonly completed?: (item: TranslationItem) => void
  readonly reused?: (event: { readonly kind: "cache" | "pending"; readonly count: number; readonly total: number }) => void
  readonly interests?: ReadonlyMap<string, AbortSignal>
  readonly priority?: (unit: TextUnit) => number
  readonly background?: boolean
  readonly resource?: string
}

function unitKey(identity: string, unit: TextUnit): string {
  const references = unit.reference?.map(({ kind, text }) => ({ kind, text })) ?? []
  return JSON.stringify([identity, unitContentKey(unit), references, "preserved" in unit && unit.preserved === true, "sensitiveValues" in unit ? unit.sensitiveValues : []])
}

export const memoryCacheMaxEntries = 1024

export const memoryCacheMaxCharacters = 1_000_000

export class TranslationStore {
  private readonly cache = new Map<string, TranslationValue>()
  private readonly pending = new Map<string, PendingUnit>()
  private readonly groups = new Set<RequestGroup>()
  private size = 0

  constructor(
    private readonly persistent?: PersistentTranslations,
    private readonly changed?: () => void
  ) {}

  progress(resource?: string): { readonly pending: number; readonly current: number } {
    let pending = 0
    let current = 0
    for (const task of this.pending.values()) {
      if (task.value !== undefined || !task.consumers.size || task.interest.signal.aborted || task.group.controller.signal.aborted) continue
      pending++
      if (resource === undefined) continue
      for (const consumer of task.consumers.values()) {
        if (consumer.resource !== resource) continue
        current++
        break
      }
    }
    return { pending, current }
  }

  translate(identity: string, input: TranslationInput, action: StoreAction, signal: AbortSignal, options: StoreTranslateOptions = {}): Promise<ReadonlyMap<string, TranslationValue>> {
    signal.throwIfAborted()
    const { force = false, completed, reused, interests, priority, background = false, resource } = options
    if (force) this.invalidate(identity, [{ units: input.units.filter((unit) => !interests?.get(unit.id)?.aborted) }])
    const values = new Map<string, TranslationValue>()
    const waiting = new Map<PendingUnit, TextUnit[]>()
    const created: RequestGroup = { controller: new AbortController(), units: new Set() }
    let cached = 0
    let shared = 0
    for (const [index, unit] of input.units.entries()) {
      if (interests?.get(unit.id)?.aborted) continue
      const key = unitKey(identity, unit)
      const value = this.cache.get(key)
      if (value !== undefined) {
        this.persistent?.touch(key)
        this.cache.delete(key)
        this.cache.set(key, value)
        values.set(unit.id, value)
        completed?.({ id: unit.id, text: value })
        cached++
        continue
      }
      let task = this.pending.get(key)
      if (task?.group.controller.signal.aborted || task?.cacheable === false) task = undefined
      if (!task) {
        let resolve!: (text: TranslationValue) => void
        let reject!: (error: unknown) => void
        const promise = new Promise<TranslationValue>((accept, fail) => {
          resolve = accept
          reject = fail
        })
        task = {
          key,
          unit: { ...unit, reference: unit.reference ?? [], id: "t" + index },
          group: created,
          interest: new AbortController(),
          consumers: new Map(),
          promise,
          resolve,
          reject,
          cacheable: true
        }
        created.units.add(task)
        this.pending.set(key, task)
      } else shared++
      const targets = waiting.get(task) ?? []
      targets.push(unit)
      waiting.set(task, targets)
    }
    if (cached) reused?.({ kind: "cache", count: cached, total: input.units.length })
    if (shared) reused?.({ kind: "pending", count: shared, total: input.units.length })
    const consumer = Symbol()
    for (const [task, targets] of waiting)
      task.consumers.set(consumer, {
        background,
        resource,
        priority: () => {
          let highest = Infinity
          for (const unit of targets) highest = Math.min(highest, priority?.(unit) ?? 2)
          return highest === Infinity ? 2 : highest
        },
        accept: (text) => {
          if (signal.aborted) return
          for (const unit of targets) {
            values.set(unit.id, text)
            completed?.({ id: unit.id, text })
          }
        }
      })
    if (created.units.size) this.startGroup(created, action, cached, input.units.length, reused)
    this.changed?.()
    if (!waiting.size) return Promise.resolve(values)
    return this.waitForConsumer(consumer, waiting, values, signal, interests)
  }

  private startGroup(created: RequestGroup, action: StoreAction, cached: number, total: number, reused: StoreTranslateOptions["reused"]): void {
    this.groups.add(created)
    const units = [...created.units]
    const byId = new Map(units.map((task) => [task.unit.id, task]))
    const accept = (item: TranslationItem, persist = true): void => {
      created.controller.signal.throwIfAborted()
      const task = byId.get(item.id)
      if (task?.interest.signal.aborted) return
      if (!task) throw Error("translation-structure-invalid")
      const text = finalizeTranslation(task.unit, item.text)
      if (task.value !== undefined) return
      if (task.cacheable) {
        const allowEviction = [...task.consumers.values()].some((consumer) => !consumer.background)
        this.remember(task.key, text, persist, allowEviction)
      }
      this.releaseReservation(task)
      for (const notify of task.consumers.values()) notify.accept(text)
      task.value = text
      this.changed?.()
      task.resolve(text)
    }
    void Promise.resolve()
      .then(async () => {
        const restored = await this.restorePersistent(units, created.controller.signal, accept)
        created.controller.signal.throwIfAborted()
        if (restored) reused?.({ kind: "cache", count: cached + restored, total })
        const remaining = {
          units: units.filter((task) => task.value === undefined && !task.interest.signal.aborted).map((task) => task.unit)
        }
        if (!remaining.units.length) return
        const content = await action(
          remaining,
          created.controller.signal,
          accept,
          new Map(units.map((task) => [task.unit.id, task.interest.signal])),
          (id) => {
            const task = byId.get(id)
            let highest = Infinity
            if (task) for (const consumer of task.consumers.values()) highest = Math.min(highest, consumer.priority())
            return highest === Infinity ? 2 : highest
          },
          (ids) => this.reserveCapacity(ids, byId)
        )
        created.controller.signal.throwIfAborted()
        if (units.every((task) => task.value !== undefined || task.interest.signal.aborted)) return
        for (const [id, text] of validateTranslations(remaining, content)) accept({ id, text })
      })
      .catch((error) => {
        for (const task of units) if (task.value === undefined) task.reject(error)
      })
      .finally(() => {
        this.groups.delete(created)
        for (const task of units) {
          this.releaseReservation(task)
          if (this.pending.get(task.key) === task) this.pending.delete(task.key)
        }
        this.changed?.()
      })
  }

  private async restorePersistent(units: readonly PendingUnit[], signal: AbortSignal, accept: (item: TranslationItem, persist?: boolean) => void): Promise<number> {
    if (!this.persistent) return 0
    let restored = 0
    let started = performance.now()
    for (const task of units) {
      if (performance.now() - started >= 8) {
        await new Promise((resolve) => setTimeout(resolve, 0))
        started = performance.now()
      }
      signal.throwIfAborted()
      const text = await this.persistent.get(task.key)
      if (text === undefined || !task.cacheable || task.interest.signal.aborted || signal.aborted) continue
      if (validateTranslation(task.unit, text)) {
        this.persistent.remove(task.key)
        continue
      }
      accept({ id: task.unit.id, text }, false)
      restored++
    }
    return restored
  }

  private reserveCapacity(ids: readonly string[], byId: ReadonlyMap<string, PendingUnit>): void {
    const requested = ids.map((id) => byId.get(id)).filter((task): task is PendingUnit => !!task && task.value === undefined && !task.interest.signal.aborted)
    for (const allowEviction of [true, false]) {
      const tasks = requested.filter((task) => [...task.consumers.values()].some((consumer) => !consumer.background) === allowEviction)
      if (!tasks.length) continue
      const reserved = this.persistent?.reserve(
        tasks.map((task) => ({ key: task.key, text: task.unit.text })),
        allowEviction
      )
      if (reserved === "full") throw new CacheCapacityFailure("persistent")
      if (reserved !== "reserved" && !allowEviction && !this.memoryFits(tasks.map((task) => ({ key: task.key, size: this.estimate(task) })))) throw new CacheCapacityFailure("memory")
      for (const task of tasks) task.reservation = reserved === "reserved" ? "persistent" : "memory"
    }
  }

  private waitForConsumer(
    consumer: symbol,
    waiting: ReadonlyMap<PendingUnit, TextUnit[]>,
    values: Map<string, TranslationValue>,
    signal: AbortSignal,
    interests?: ReadonlyMap<string, AbortSignal>
  ): Promise<ReadonlyMap<string, TranslationValue>> {
    return new Promise((resolve, reject) => {
      const subscriptions: (() => void)[] = []
      const releaseTask = (task: PendingUnit, reason: unknown): void => {
        task.consumers.delete(consumer)
        if (!task.consumers.size && task.value === undefined) {
          task.cacheable = false
          this.releaseReservation(task)
          task.interest.abort(reason)
          task.reject(task.interest.signal.reason)
        }
      }
      const abortUnusedGroup = (group: RequestGroup, reason: unknown): void => {
        if ([...group.units].every((unit) => !unit.consumers.size) && [...group.units].some((unit) => unit.value === undefined)) group.controller.abort(reason)
      }
      const release = (): void => {
        signal.removeEventListener("abort", cancel)
        for (const unsubscribe of subscriptions) unsubscribe()
        const reason: unknown = signal.aborted ? signal.reason : "consumer-released"
        const groups = new Set<RequestGroup>()
        for (const task of waiting.keys()) {
          releaseTask(task, reason)
          groups.add(task.group)
        }
        for (const group of groups) abortUnusedGroup(group, reason)
        this.changed?.()
      }
      const cancel = (): void => {
        release()
        reject(signal.reason)
      }
      signal.addEventListener("abort", cancel, { once: true })
      const promises = [...waiting].map(([task, targets]) => {
        if (!interests) return task.promise
        let detach!: () => void
        const detached = new Promise<undefined>((resolve) => {
          detach = () => resolve(undefined)
        })
        for (const target of targets.slice()) {
          const interest = interests.get(target.id)
          if (!interest) continue
          const cancelTarget = (): void => {
            const index = targets.indexOf(target)
            if (index < 0) return
            targets.splice(index, 1)
            if (!targets.length) {
              detach()
              releaseTask(task, interest.reason)
              abortUnusedGroup(task.group, interest.reason)
              this.changed?.()
            }
          }
          interest.addEventListener("abort", cancelTarget, { once: true })
          subscriptions.push(() => interest.removeEventListener("abort", cancelTarget))
          if (interest.aborted) cancelTarget()
        }
        return Promise.race([detached, task.promise])
      })
      void Promise.all(promises).then(
        (texts) => {
          if (signal.aborted) return
          let index = 0
          for (const targets of waiting.values()) {
            const text = texts[index]
            if (text !== undefined) for (const unit of targets) values.set(unit.id, text)
            index++
          }
          release()
          resolve(values)
        },
        (error) => {
          release()
          reject(error)
        }
      )
      if (signal.aborted) cancel()
    })
  }

  clear(reason: CancellationReason = "extension-disposed", keepCache = false): void {
    for (const group of this.groups) {
      for (const task of group.units) {
        task.cacheable = false
        this.releaseReservation(task)
      }
      group.controller.abort(reason)
    }
    this.groups.clear()
    this.pending.clear()
    if (!keepCache) {
      this.cache.clear()
      this.size = 0
    }
    this.changed?.()
  }

  invalidate(identity: string, inputs: readonly TranslationInput[]): void {
    for (const input of inputs)
      for (const unit of input.units) {
        const key = unitKey(identity, unit)
        this.remove(key)
        this.persistent?.remove(key)
        const task = this.pending.get(key)
        if (task) task.cacheable = false
      }
  }

  retainUnchanged(identity: string, previous: PreparedInput, current: PreparedInput, edits: readonly (readonly SourceEdit[])[]): void {
    const unchanged = unchangedUnitRanges(previous.units, edits)
    for (const unit of current.units) {
      const before = unchanged.get(unit.start + ":" + unit.end)
      if (!before || JSON.stringify(unitContentKey(before)) !== JSON.stringify(unitContentKey(unit))) continue
      const text = this.cache.get(unitKey(identity, before))
      // Completed results retain their kind across an unchanged source range. Pending work
      // keeps its original context and remains subject to consumer cancellation.
      if (text !== undefined) this.remember(unitKey(identity, unit), text)
    }
  }

  private remove(key: string): void {
    const previous = this.cache.get(key)
    if (previous !== undefined) this.size -= key.length + translationText(previous).length
    this.cache.delete(key)
  }

  private releaseReservation(task: PendingUnit): void {
    if (task.reservation === "persistent") this.persistent?.releaseReservation(task.key)
    task.reservation = undefined
  }

  private estimate(task: PendingUnit): number {
    return task.key.length + task.unit.text.length * 2 + 256
  }

  private memoryFits(additions: readonly { readonly key: string; readonly size: number }[]): boolean {
    const sizes = new Map(additions.map(({ key, size }) => [key, size]))
    for (const task of this.pending.values()) if (task.reservation === "memory" && task.value === undefined && !sizes.has(task.key)) sizes.set(task.key, this.estimate(task))
    let entries = this.cache.size
    let size = this.size
    for (const [key, next] of sizes) {
      const previous = this.cache.get(key)
      if (previous === undefined) entries++
      size += next - (previous === undefined ? 0 : key.length + translationText(previous).length)
    }
    return entries <= memoryCacheMaxEntries && size <= memoryCacheMaxCharacters
  }

  private remember(key: string, text: TranslationValue, persist = true, allowEviction = true): void {
    const stored = persist && typeof text === "string" ? this.persistent?.set(key, text, allowEviction) : undefined
    if (!allowEviction && stored === false) throw new CacheCapacityFailure("persistent")
    const size = key.length + translationText(text).length
    if (!allowEviction && !this.memoryFits([{ key, size }])) {
      if (persist && stored !== true) throw new CacheCapacityFailure("memory")
      return
    }
    if (size > memoryCacheMaxCharacters) return
    this.remove(key)
    this.cache.set(key, text)
    this.size += size
    while (this.cache.size > memoryCacheMaxEntries || this.size > memoryCacheMaxCharacters) this.remove(this.cache.keys().next().value!)
  }
}
