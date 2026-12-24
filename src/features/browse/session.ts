import type { TranslationInput } from "../../model/translation.ts"
import type { TranslationItem, TranslationValue } from "../../model/translation.ts"
import type { ParsedDocument, TextUnit } from "../../model/document.ts"
import { ParseFailure } from "../../model/diagnostics.ts"
import type { CancellationReason } from "../../model/diagnostics.ts"
import { unchangedRange, unitContentKey } from "../../documents/edits.ts"
import type { SourceEdit } from "../../documents/edits.ts"

export interface VisibleRange {
  readonly start: number
  readonly end: number
}

export type BrowseTranslationScope = "viewport" | "document"

export interface TranslatedUnit extends TextUnit {
  readonly translation: TranslationValue
}

export interface BrowseSnapshot {
  readonly scope: "document" | "blocks"
  readonly translationScope: BrowseTranslationScope
  readonly version: number
  readonly status: "planning" | "working" | "ready" | "cancelled" | "error"
  readonly pending: number
  readonly total: number | undefined
  readonly failedUnits: readonly { readonly unit: TextUnit; readonly code: string }[]
  readonly loading: readonly TextUnit[]
  readonly units: readonly TranslatedUnit[]
  readonly errors: readonly string[]
}

export type Translate = (
  input: TranslationInput,
  signal: AbortSignal,
  force?: boolean,
  completed?: (item: TranslationItem) => void,
  interests?: ReadonlyMap<string, AbortSignal>
) => Promise<ReadonlyMap<string, TranslationValue>>

interface BrowseRequest {
  readonly controller: AbortController
  readonly units: Map<string, { readonly unit: TextUnit; readonly controller: AbortController }>
}

export class BrowseSession {
  private readonly preparationWindow: number
  private readonly inflight = new Set<BrowseRequest>()
  private units: readonly TextUnit[] = []
  private planningErrors: readonly string[] = []
  private readonly failures = new Map<string, string>()
  private readonly translations = new Map<string, TranslatedUnit>()
  private readonly selected = new Set<string>()
  private paused = false
  private ranges: readonly VisibleRange[] = []
  private version = 0
  private awaitingParse = false
  private snapshotCache: BrowseSnapshot | undefined

  constructor(
    private readonly translate: Translate,
    private readonly changed: () => void,
    private readonly failed?: (error: unknown) => void,
    private scope: BrowseSnapshot["scope"] = "document",
    private readonly translationScope: BrowseTranslationScope = "viewport",
    maxItemsPerRequest = 0
  ) {
    // Allow four default maximum batches, or one larger configured batch.
    this.preparationWindow = Math.max(120, maxItemsPerRequest)
  }

  update(document: ParsedDocument, version: number): void {
    const retained = this.awaitingParse && this.version === version ? new Map([...this.translations.values()].map((unit) => [unit.start + ":" + unit.end, unit])) : undefined
    this.reset(version)
    this.units = document.groups.flatMap((group) => group.units)
    for (const unit of this.units) {
      const before = retained?.get(unit.start + ":" + unit.end)
      if (before && JSON.stringify(unitContentKey(before)) === JSON.stringify(unitContentKey(unit))) this.translations.set(unit.id, { ...unit, translation: before.translation })
    }
    this.planningErrors = document.errors.map((error) => error.code)
    for (const diagnostic of document.errors) this.failed?.(new ParseFailure(diagnostic))
    this.notifyChanged()
  }

  reject(version: number, code: string): void {
    this.reset(version)
    this.planningErrors = [code]
    this.notifyChanged()
  }

  invalidate(version: number, edits?: readonly SourceEdit[]): void {
    const retained = edits && this.scope === "document" ? [...this.translations.values()] : []
    this.reset(version)
    this.awaitingParse = true
    if (!edits) {
      this.notifyChanged()
      return
    }
    const batches = [edits]
    for (const unit of retained) {
      const bounds = unit.display ?? unit
      // A boundary edit can extend prose or merge it with its neighbour. Only
      // inserted line separators can safely leave the old body visible.
      if (edits.some((edit) => (edit.rangeOffset === bounds.end || edit.rangeOffset + edit.rangeLength === bounds.start) && (edit.rangeLength > 0 || /[^\r\n]/.test(edit.text)))) continue
      const range = unchangedRange(unit, batches)
      const display = unit.display && unchangedRange(unit.display, batches)
      if (range && (!unit.display || display)) this.translations.set(unit.id, { ...unit, ...range, ...(display ? { display } : {}) })
    }
    this.notifyChanged()
  }

  private reset(version: number): void {
    this.stopRequests("document-changed")
    this.version = version
    this.awaitingParse = false
    this.snapshotCache = undefined
    this.translations.clear()
    this.failures.clear()
    this.selected.clear()
    this.units = []
    this.planningErrors = []
  }

  setVisibleRanges(ranges: readonly VisibleRange[], force = false): void {
    this.ranges = ranges
    if (this.paused || this.awaitingParse) return
    const pending = new Set([...this.inflight].flatMap((request) => [...request.units.keys()]))
    const visible: TextUnit[] = []
    const offscreen: TextUnit[] = []
    for (const unit of this.units) {
      if (this.scope === "blocks" && !this.selected.has(unit.id)) continue
      if (this.translations.has(unit.id) || this.failures.has(unit.id) || pending.has(unit.id)) continue
      if (ranges.some((range) => unit.start <= range.end && unit.end >= range.start)) visible.push(unit)
      else if (this.scope === "document" && this.translationScope === "document") offscreen.push(unit)
    }
    // Bound preparation and consumer state before the shared HTTP queue. A newly
    // visible unit can still overtake this window without cancelling its tail.
    const available = this.failures.size ? 0 : Math.max(0, this.preparationWindow - pending.size - visible.length)
    this.request(visible.concat(offscreen.slice(0, available)), force)
  }

  retranslate(range: VisibleRange): boolean {
    if (this.awaitingParse) return false
    const units = this.units.filter((unit) => {
      const display = unit.display ?? unit
      return range.start === range.end ? display.start <= range.start && range.start < display.end : display.start < range.end && range.start < display.end
    })
    if (!units.length) return false
    if (this.scope === "blocks") this.paused = false
    for (const unit of units) {
      if (this.scope === "blocks") this.selected.add(unit.id)
      this.translations.delete(unit.id)
      this.failures.delete(unit.id)
      for (const request of this.inflight) {
        const pending = request.units.get(unit.id)
        request.units.delete(unit.id)
        pending?.controller.abort("retranslation")
        if (!request.units.size) {
          this.inflight.delete(request)
          request.controller.abort("retranslation")
        }
      }
    }
    this.request(units, true)
    return true
  }

  private request(units: readonly TextUnit[], force: boolean): void {
    if (!units.length) return
    const input: TranslationInput = { units }
    const controller = new AbortController()
    const signal = controller.signal
    const request: BrowseRequest = { controller, units: new Map(units.map((unit) => [unit.id, { unit, controller: new AbortController() }])) }
    this.inflight.add(request)
    this.snapshotCache = undefined
    const accept = (item: TranslationItem): void => {
      if (signal.aborted || !this.inflight.has(request) || this.translations.has(item.id)) return
      const unit = request.units.get(item.id)?.unit
      if (!unit) return
      this.translations.set(unit.id, { ...unit, translation: item.text })
      request.units.delete(item.id)
      this.notifyChanged()
    }
    void this.translate(input, signal, force, accept, new Map([...request.units].map(([id, pending]) => [id, pending.controller.signal])))
      .then((result) => {
        signal.throwIfAborted()
        for (const { unit } of request.units.values()) {
          const text = result.get(unit.id)
          if (text === undefined) throw Error("translation-items-mismatch")
          accept({ id: unit.id, text })
        }
      })
      .catch((error) => {
        if (signal.aborted) return
        const code = error instanceof Error && /^(?:(?:service|translation)-[a-z0-9-]+|prompt-template-invalid)$/.test(error.message) ? error.message : "translation-failed"
        const missing = [...request.units.values()].filter(({ unit }) => !this.translations.has(unit.id))
        for (const { unit } of missing) this.failures.set(unit.id, code)
        if (missing.length) this.failed?.(error)
      })
      .finally(() => {
        if (this.inflight.delete(request)) {
          if (!this.failures.size && this.scope === "document" && this.translationScope === "document") this.setVisibleRanges(this.ranges)
          this.notifyChanged()
        }
      })
    this.notifyChanged()
  }

  enableBrowse(): void {
    this.scope = "document"
    this.selected.clear()
    this.restart()
  }

  restart(force = false): void {
    this.paused = false
    this.failures.clear()
    if (force) {
      this.stopRequests("retranslation")
      this.translations.clear()
    }
    this.setVisibleRanges(this.ranges, force)
    this.notifyChanged()
  }

  cancel(reason: CancellationReason = "user-cancelled"): void {
    this.stopRequests(reason)
    this.paused = true
    this.notifyChanged()
  }

  inspect(): BrowseSnapshot {
    if (this.snapshotCache) return this.snapshotCache
    const loading = [...this.inflight].flatMap((request) => [...request.units.values()].map(({ unit }) => unit).filter((unit) => !this.translations.has(unit.id)))
    const errors = [...this.planningErrors, ...new Set(this.failures.values())]
    const snapshot: BrowseSnapshot = {
      scope: this.scope,
      translationScope: this.translationScope,
      version: this.version,
      status: this.inflight.size ? "working" : this.paused ? "cancelled" : this.awaitingParse ? "planning" : errors.length ? "error" : "ready",
      pending: this.inflight.size,
      total: this.awaitingParse ? undefined : this.scope === "document" ? this.units.length : this.selected.size,
      failedUnits: this.units.filter((unit) => this.failures.has(unit.id)).map((unit) => ({ unit, code: this.failures.get(unit.id)! })),
      loading,
      units: [...this.translations.values()].sort((a, b) => a.start - b.start),
      errors
    }
    this.snapshotCache = snapshot
    return snapshot
  }

  dispose(reason: CancellationReason = "extension-disposed"): void {
    this.stopRequests(reason)
    this.paused = true
    this.translations.clear()
    this.units = []
    this.notifyChanged()
  }

  private notifyChanged(): void {
    this.snapshotCache = undefined
    this.changed()
  }

  private stopRequests(reason: CancellationReason): void {
    for (const request of this.inflight) request.controller.abort(reason)
    this.inflight.clear()
    this.snapshotCache = undefined
  }
}
