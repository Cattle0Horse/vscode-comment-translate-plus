import * as vscode from "vscode"
import { join } from "node:path"
import { diskCacheConfiguration, getTranslationSettings, termSourcesSnapshot } from "./configuration.ts"
import type { TranslationSettings } from "./configuration.ts"
import { HostLogger } from "./logger.ts"
import { RequestGate } from "../translation/requestGate.ts"
import { prepareInput } from "../translation/prepare.ts"
import { TranslationService } from "../translation/engine.ts"
import { TranslationStore } from "../translation/store.ts"
import type { TextUnit, ParsedDocument } from "../model/document.ts"
import type { SourceEdit } from "../documents/edits.ts"
import type { PreparedInput, PreserveTerms, TranslationInput, TranslationItem, TranslationValue } from "../model/translation.ts"
import { TranslationFailure } from "../model/diagnostics.ts"
import { TermFiles } from "./termFiles.ts"
import type { prepareSelection } from "../documents/selection.ts"
import { PersistentCache } from "./persistentCache.ts"
import { emptyPreserveTerms } from "../documents/terms.ts"

export interface RuntimeTranslateOptions {
  readonly force?: boolean
  readonly completed?: (item: TranslationItem) => void
  readonly settings?: TranslationSettings
  readonly interests?: ReadonlyMap<string, AbortSignal>
  readonly priority?: (unit: TextUnit) => number
  readonly background?: boolean
}

export class TranslationRuntime implements vscode.Disposable {
  readonly terms: TermFiles
  private readonly gate = new RequestGate(2, 2)
  private readonly persistent: PersistentCache
  private readonly store: TranslationStore
  private readonly service = new TranslationService()
  private readonly logger: HostLogger
  private activeDocument: vscode.TextDocument | undefined
  private visibleRanges: readonly { start: number; end: number }[] = []
  private disposed = false
  private translating = 0
  private readonly changes = new vscode.EventEmitter<void>()
  readonly onDidChangeProgress = this.changes.event

  constructor(context: vscode.ExtensionContext, home?: string) {
    this.logger = new HostLogger(home)
    this.persistent = new PersistentCache(join(context.globalStorageUri.fsPath, "translation-cache.sqlite"), () => {
      this.logger.diagnostic("warning", "持久化翻译缓存读写失败或数据损坏，未命中项将继续正常翻译。")
      if (!this.disposed) void vscode.window.showWarningMessage("持久化翻译缓存读写失败或数据损坏，未命中项将继续正常翻译。")
    })
    this.store = new TranslationStore(this.persistent, () => this.progressChanged())
    this.terms = new TermFiles(context, home)
    this.configureLog()
    void this.configureCache()
  }

  progress(uri?: vscode.Uri): { readonly pending: number; readonly current: number } {
    return this.store.progress(uri?.toString())
  }

  get isWorking(): boolean {
    return this.translating > 0
  }

  cacheSnapshot() {
    return this.persistent.snapshot()
  }

  private progressChanged(): void {
    if (!this.disposed) this.changes.fire()
  }

  configureCache(): Promise<void> {
    if (this.disposed) return Promise.resolve()
    const config = diskCacheConfiguration()
    if (!config) {
      this.logger.diagnostic("warning", "持久化缓存配置无效，继续使用上次有效配置（初始为关闭）。")
      return Promise.resolve()
    }
    return this.persistent.configure(config)
  }

  async clearPersistentCache(): Promise<void> {
    if (this.disposed) throw Error("extension-disposed")
    await this.persistent.clear()
  }

  async settings(uri?: vscode.Uri, usePreserveTerms = true): Promise<TranslationSettings> {
    if (this.disposed) throw Error("extension-disposed")
    if (!usePreserveTerms) return getTranslationSettings(uri, emptyPreserveTerms)
    while (!this.disposed) {
      const before = JSON.stringify(termSourcesSnapshot(uri).inspected)
      let terms: PreserveTerms
      try {
        terms = await this.terms.get(uri)
      } catch (error) {
        if (!this.disposed && before !== JSON.stringify(termSourcesSnapshot(uri).inspected)) continue
        throw error
      }
      if (before !== JSON.stringify(termSourcesSnapshot(uri).inspected)) continue
      if (this.disposed) break
      return getTranslationSettings(uri, terms)
    }
    throw Error("extension-disposed")
  }

  refreshPriorities(): void {
    const editor = vscode.window.activeTextEditor
    this.activeDocument = editor?.document
    this.visibleRanges = editor?.visibleRanges.map((range) => ({ start: editor.document.offsetAt(range.start), end: editor.document.offsetAt(range.end) })) ?? []
  }

  async translate(document: vscode.TextDocument, batch: TranslationInput, signal: AbortSignal, options: RuntimeTranslateOptions = {}): Promise<ReadonlyMap<string, TranslationValue>> {
    if (this.disposed) throw Error("extension-disposed")
    if (this.translating === 0) this.refreshPriorities()
    const version = document.version
    this.translating++
    this.progressChanged()
    try {
      const configured = options.settings ?? (await this.settings(document.uri))
      signal.throwIfAborted()
      this.gate.configure(configured.rate, configured.maxConcurrentRequests)
      const units: PreparedInput["units"][number][] = []
      let started = performance.now()
      for (let index = 0; index < batch.units.length; index += 100) {
        signal.throwIfAborted()
        units.push(...(await prepareInput(configured, { units: batch.units.slice(index, index + 100) })).units)
        if (performance.now() - started >= 8) {
          await new Promise((resolve) => setTimeout(resolve, 0))
          started = performance.now()
        }
      }
      signal.throwIfAborted()
      const sensitive = units.flatMap((unit) => unit.sensitiveValues ?? [])
      return await this.store.translate(
        configured.identity,
        { units },
        (canonical, requestSignal, accepted, interests, priority, admit) =>
          this.service.request(configured, canonical, requestSignal, this.gate, {
            completed: accepted,
            trace: {
              details: this.logger.detailsEnabled,
              emit: (event) => this.logger.record(event, configured, document, version, batch, sensitive)
            },
            interests,
            priority,
            admit
          }),
        signal,
        {
          force: options.force,
          completed: options.completed,
          reused: (event) => this.logger.reused(event, document, version, configured),
          interests: options.interests,
          priority:
            options.priority ??
            ((unit: TextUnit) => {
              if (this.activeDocument !== document) return 2
              return this.visibleRanges.some((range) => unit.start <= range.end && unit.end >= range.start) ? 0 : 1
            }),
          background: options.background,
          resource: document.uri.toString()
        }
      )
    } finally {
      this.translating--
      this.progressChanged()
    }
  }

  async translateSelection(document: vscode.TextDocument, selection: ReturnType<typeof prepareSelection>, signal: AbortSignal): Promise<TranslationValue> {
    const translations = new Map<string, TranslationValue>()
    try {
      await this.translate(document, selection, signal, { completed: (item) => translations.set(item.id, item.text), settings: await this.settings(document.uri, false) })
    } catch (error) {
      // The request already reports failed items. Keep their source while displaying accepted neighbours.
      if (!(error instanceof TranslationFailure) || !error.reported || !translations.size) throw error
    }
    signal.throwIfAborted()
    const candidates = [...translations.values()].filter((value) => typeof value !== "string")
    if (!candidates.length) return selection.restore(new Map([...translations].filter((entry): entry is [string, string] => typeof entry[1] === "string")))
    let text = ""
    let cursor = 0
    for (const unit of selection.units) {
      const start = unit.start - selection.target.start
      const value = translations.get(unit.id)
      text += selection.target.text.slice(cursor, start) + (typeof value === "string" ? value : (value?.text ?? unit.text))
      cursor = unit.end - selection.target.start
    }
    text += selection.target.text.slice(cursor)
    return { ...candidates[candidates.length - 1], text }
  }

  async translateUnits(
    document: vscode.TextDocument,
    parsed: ParsedDocument,
    signal: AbortSignal,
    progress?: (translations: ReadonlyMap<string, TranslationValue>) => void,
    settings?: TranslationSettings
  ): Promise<ReadonlyMap<string, TranslationValue>> {
    const input = { units: parsed.groups.flatMap((group) => group.units) }
    const translations = new Map<string, TranslationValue>()
    const completed = progress
      ? (item: TranslationItem) => {
          signal.throwIfAborted()
          translations.set(item.id, item.text)
          progress(translations)
        }
      : undefined
    const result = await this.translate(document, input, signal, { completed, settings })
    signal.throwIfAborted()
    for (const [id, text] of result) translations.set(id, text)
    progress?.(translations)
    return translations
  }

  async invalidate(document: vscode.TextDocument, parsed: ParsedDocument): Promise<void> {
    const version = document.version
    const settings = await this.settings(document.uri)
    if (document.isClosed || document.version !== version) return
    const input = await prepareInput(settings, { units: parsed.groups.flatMap((group) => group.units) })
    if (document.isClosed || document.version !== version) return
    this.store.invalidate(settings.identity, [input])
  }

  async retainUnchanged(document: vscode.TextDocument, previous: ParsedDocument, current: ParsedDocument, edits: readonly (readonly SourceEdit[])[]): Promise<void> {
    const version = document.version
    const settings = await this.settings(document.uri)
    if (document.isClosed || document.version !== version) return
    const [before, after] = await Promise.all([
      prepareInput(settings, { units: previous.groups.flatMap((group) => group.units) }),
      prepareInput(settings, { units: current.groups.flatMap((group) => group.units) })
    ])
    if (document.isClosed || document.version !== version) return
    this.store.retainUnchanged(settings.identity, before, after, edits)
  }

  reset(): void {
    this.store.clear("configuration-changed", true)
    this.service.clear()
  }

  diagnose(error: unknown, uri?: vscode.Uri): string {
    return this.logger.diagnose(error, uri)
  }

  showErrors(): void {
    this.logger.showErrors()
  }

  configureLog(): void {
    this.logger.configure()
  }

  isLogFile(uri: vscode.Uri): boolean {
    return this.logger.isLogFile(uri)
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.changes.dispose()
    this.terms.dispose()
    this.store.clear()
    this.service.clear()
    this.gate.dispose()
    await this.persistent.close()
    await this.logger.close()
  }
}
