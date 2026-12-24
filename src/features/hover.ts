import * as vscode from "vscode"
import { translatedMarkdown, translationDisplayText, hoverTranslationText } from "../documents/presentation.ts"
import type { TextUnit } from "../model/document.ts"
import type { TranslationValue } from "../model/translation.ts"
import { describeError } from "../model/diagnostics.ts"
import type { CancellationReason } from "../model/diagnostics.ts"

interface PendingHover {
  readonly controller: AbortController
  target?: string
}

function hoverMarkdown(item: vscode.MarkdownString | vscode.MarkedString): string {
  return typeof item === "string" ? item : "language" in item ? new vscode.MarkdownString().appendCodeblock(item.value, item.language).value : item.value
}

export class TranslationHover implements vscode.Disposable, vscode.HoverProvider {
  private readonly guards = new Set<string>()
  private readonly pending = new Map<string, Set<PendingHover>>()

  private readonly registration: vscode.Disposable

  constructor(
    private readonly documents: DocumentReader,
    private readonly translations: TranslationRuntime,
    private readonly editing: (uri: vscode.Uri) => boolean
  ) {
    this.registration = vscode.languages.registerHoverProvider("*", this)
  }

  async provideHover(document: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken): Promise<vscode.Hover | undefined> {
    if (this.documents.isExcluded(document)) return
    // Hover can be retriggered by editor layout changes while typing.
    // Do not bypass the shared edit debounce for browse/preview documents.
    if (this.editing(document.uri)) return
    const config = vscode.workspace.getConfiguration("commentTranslatePlus", document.uri)
    if (!config.get<boolean>("hover.enabled", true)) return
    const version = document.version
    const uri = document.uri.toString()
    const key = uri + ":" + version + ":" + document.offsetAt(position)
    if (this.guards.has(key) || token.isCancellationRequested) return
    const controller = new AbortController()
    let cancelTimer: ReturnType<typeof setTimeout> | undefined
    const cancellation = token.onCancellationRequested(() => {
      cancelTimer ??= setTimeout(() => controller.abort("hover-cancelled"), 200)
    })
    const request: PendingHover = { controller }
    const active = this.pending.get(uri) ?? new Set()
    active.add(request)
    this.pending.set(uri, active)
    try {
      const contents: vscode.MarkdownString[] = []
      let header: vscode.MarkdownString | undefined
      let range: vscode.Range | undefined
      const offset = document.offsetAt(position)
      let unit: TextUnit | undefined
      let selected: ReturnType<DocumentReader["selection"]> | undefined
      const editor = vscode.window.activeTextEditor
      const selection =
        editor?.document === document && config.get<boolean>("hover.selection", true)
          ? editor.selections.find((selection) => !selection.isEmpty && selection.contains(position))
          : undefined
      if (selection) {
        selected = this.documents.selection(document, selection)
        unit = selected.target
      } else {
        unit = await this.documents.target(document, offset)
        if (unit?.kind && !config.get<boolean>("hover." + (unit.kind === "comment" ? "comments" : "strings"), unit.kind === "comment")) unit = undefined
        if (!unit && config.get<boolean>("hover.identifiers", true)) unit = await this.documents.identifier(document, offset)
      }
      controller.signal.throwIfAborted()
      if (token.isCancellationRequested || document.isClosed || document.version !== version) return
      const target = unit
        ? new vscode.Range(document.positionAt(unit.start), document.positionAt(unit.end))
        : (document.getWordRangeAtPosition(position) ?? new vscode.Range(position, position))
      request.target = version + ":" + document.offsetAt(target.start) + ":" + document.offsetAt(target.end)
      // Native hover restarts as the mouse crosses characters; only a different text target cancels its translation.
      for (const other of active) if (other !== request && other.target !== undefined && other.target !== request.target) other.controller.abort("hover-target-changed")
      let others: vscode.Hover[] | undefined
      if (unit?.kind === "identifier" || config.get<boolean>("hover.documentation", true)) {
        this.guards.add(key)
        try {
          others = await vscode.commands.executeCommand<vscode.Hover[]>("vscode.executeHoverProvider", document.uri, position)
        } finally {
          this.guards.delete(key)
        }
      }
      if (unit?.kind === "identifier") {
        const reference = [...(unit.reference ?? [])]
        let remaining = 4096
        for (const hover of others ?? []) {
          for (const item of hover.contents) {
            const markdown = hoverMarkdown(item)
            if (!markdown || markdown.includes("[注释翻译+]")) continue
            if (markdown.length > remaining) continue
            reference.push({ kind: "Documentation", text: markdown })
            remaining -= markdown.length
          }
        }
        unit = { ...unit, reference }
      }
      controller.signal.throwIfAborted()
      if (token.isCancellationRequested || document.isClosed || document.version !== version) return
      if (unit) {
        const identity = unit.kind === "identifier" ? undefined : await replacementIdentity(document.uri, this.translations)
        controller.signal.throwIfAborted()
        if (document.isClosed || document.version !== version) return
        let translated: TranslationValue | undefined
        if (selected) {
          translated = await this.translations.translateSelection(document, selected, controller.signal)
        } else {
          const settings = await this.translations.settings(document.uri, false)
          const result = await this.translations.translate(document, { units: [unit] }, controller.signal, false, undefined, settings)
          translated = result.get(unit.id)
        }
        // Source and selection results are finalized before presentation, including decoded strings.
        if (translated && translated !== unit.text) {
          const content = new vscode.MarkdownString()
          content.appendCodeblock(
            hoverTranslationText(typeof translated === "string" ? translationDisplayText(translated, unit.format, unit) : translated.text),
            typeof translated === "string" && unit.kind !== "identifier" ? (unit.language ?? document.languageId) : "text"
          )
          contents.push(content)
          range = new vscode.Range(document.positionAt(unit.start), document.positionAt(unit.end))
          header = new vscode.MarkdownString("[注释翻译+]", true)
          if (unit.kind === "identifier") header.appendText(" " + unit.text)
          if (identity && typeof translated === "string" && (document.isUntitled || vscode.workspace.fs.isWritableFileSystem(document.uri.scheme) === true)) {
            const replacement: SourceReplacement = { uri, version, start: unit.start, end: unit.end, source: unit.text, text: translated, identity }
            // VS Code decodes command queries again before parsing JSON; protect literal percent escapes in all snapshot fields.
            const args = encodeURIComponent(JSON.stringify([replacement]).replaceAll("%", "\\u0025"))
              .replaceAll("(", "%28")
              .replaceAll(")", "%29")
            header.appendMarkdown(" &nbsp; [$(replace)](command:commentTranslatePlus.replacement.applyHover?" + args + ' "替换")')
            header.isTrusted = { enabledCommands: ["commentTranslatePlus.replacement.applyHover"] }
          }
        }
      }
      if (config.get<boolean>("hover.documentation", true)) {
        for (const hover of others ?? []) {
          const group: vscode.MarkdownString[] = []
          let changed = false
          for (const item of hover.contents) {
            const markdown = hoverMarkdown(item)
            if (!markdown || markdown.includes("[注释翻译+]")) continue
            const translated = await this.translateMarkdown(document, markdown, controller.signal)
            changed ||= translated !== markdown
            const content = new vscode.MarkdownString(translated, true)
            content.baseUri = typeof item !== "string" && "baseUri" in item ? item.baseUri : document.uri
            group.push(content)
          }
          if (changed) {
            contents.push(...group)
            range ??= hover.range
          }
        }
        for (const diagnostic of vscode.languages.getDiagnostics(document.uri)) {
          if (!diagnostic.range.contains(position)) continue
          const translated = await this.translateMarkdown(document, diagnostic.message, controller.signal)
          if (translated === diagnostic.message) continue
          const content = new vscode.MarkdownString(translated, true)
          content.baseUri = document.uri
          const code = typeof diagnostic.code === "object" ? diagnostic.code.value : diagnostic.code
          const metadata = (diagnostic.source ?? "") + (code === undefined ? "" : "(" + code + ")")
          if (metadata) content.appendText(" " + metadata)
          contents.push(content)
          range ??= diagnostic.range
        }
      }
      controller.signal.throwIfAborted()
      if (token.isCancellationRequested || !contents.length || document.isClosed || document.version !== version) return
      if (config.get<boolean>("hover.nearCursor", true)) {
        const near = new vscode.Range(position.line, Math.max(0, position.character - 10), position.line, Math.min(document.lineAt(position.line).text.length, position.character + 10))
        range = range?.intersection(near) ?? near
      }
      return new vscode.Hover(header ? [header, ...contents] : contents, range)
    } catch (error) {
      if (token.isCancellationRequested || controller.signal.aborted || document.version !== version || document.isClosed) return
      const code = this.translations.diagnose(error, document.uri)
      return new vscode.Hover(new vscode.MarkdownString("[注释翻译+]\n\n").appendText(describeError(code)), new vscode.Range(position, position))
    } finally {
      clearTimeout(cancelTimer)
      cancellation.dispose()
      active.delete(request)
      if (!active.size) this.pending.delete(uri)
    }
  }

  private async translateMarkdown(document: vscode.TextDocument, markdown: string, signal: AbortSignal): Promise<string> {
    const parsed = await this.documents.parseSource(markdown, "markdown", () => signal.throwIfAborted())
    if (!parsed.groups.some((group) => group.units.length)) return markdown
    return translatedMarkdown(parsed, await this.translations.translateUnits(document, parsed, signal, undefined, await this.translations.settings(document.uri, false)))
  }

  cancel(uri: vscode.Uri, reason: CancellationReason): void {
    for (const request of this.pending.get(uri.toString()) ?? []) request.controller.abort(reason)
  }

  dispose(): void {
    for (const active of this.pending.values()) for (const request of active) request.controller.abort("extension-disposed")
    this.pending.clear()
    this.registration.dispose()
  }
}

import { replacementIdentity } from "./replacement.ts"
import type { SourceReplacement } from "./replacement.ts"
import type { DocumentReader } from "../host/documents.ts"
import type { TranslationRuntime } from "../host/translations.ts"
