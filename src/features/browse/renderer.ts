import * as vscode from "vscode"
import type { BrowseSnapshot } from "./session.ts"
import { displayMode } from "../../host/configuration.ts"
import { translationDisplayText, displayTranslations, readingText, hoverTranslationText } from "../../documents/presentation.ts"
import type { DisplayTranslation } from "../../documents/presentation.ts"

interface DisplayUnit {
  readonly unit: DisplayTranslation
  readonly column: number
  readonly nextLine: number
  readonly text: string
}

class TranslationLens extends vscode.CodeLens {
  constructor(
    readonly document: vscode.TextDocument,
    readonly version: number,
    line: number
  ) {
    super(new vscode.Range(line, 0, line, 0))
  }
}

export class BrowseRenderer implements vscode.Disposable, vscode.CodeLensProvider {
  private timer: ReturnType<typeof setTimeout> | undefined
  private refreshLenses = false
  private disposed = false
  private readonly changed = new vscode.EventEmitter<void>()
  readonly onDidChangeCodeLenses = this.changed.event
  private readonly contrast = vscode.window.createTextEditorDecorationType({
    before: {
      color: new vscode.ThemeColor("editorCodeLens.foreground"),
      textDecoration: "none; display: inline-block; position: relative; width: 0; top: -1.2em; font-size: 1em; line-height: 1em;"
    }
  })
  private readonly tail = vscode.window.createTextEditorDecorationType({
    after: {
      color: new vscode.ThemeColor("editorCodeLens.foreground"),
      textDecoration: "none; position: absolute; left: 0; top: 100%; width: 0; height: 1em; font-size: 1em; line-height: 1em; white-space: pre;"
    }
  })
  private readonly inplace = vscode.window.createTextEditorDecorationType({ textDecoration: "none; display: none;", before: { color: new vscode.ThemeColor("editor.foreground") } })
  private readonly subscriptions: vscode.Disposable[]
  private readonly loading: vscode.TextEditorDecorationType
  private readonly resolved = new Map<string, { version: number; lines: Set<number> }>()
  private readonly painted = new Set<vscode.TextEditor>()
  private readonly displayCache = new WeakMap<BrowseSnapshot, { readonly version: number; readonly tabSize: number; readonly items: readonly DisplayUnit[] }>()
  private suppressedLensLines = new Map<vscode.TextDocument, Set<number>>()

  constructor(
    extensionUri: vscode.Uri,
    private readonly snapshot: (uri: vscode.Uri) => BrowseSnapshot | undefined
  ) {
    this.loading = vscode.window.createTextEditorDecorationType({
      after: {
        contentIconPath: vscode.Uri.joinPath(extensionUri, "dist/loading.svg"),
        width: "1em",
        height: "1em",
        textDecoration: "none; position: absolute; margin-left: 0.5em;"
      }
    })
    this.subscriptions = [
      vscode.languages.registerCodeLensProvider("*", this),
      vscode.window.onDidChangeTextEditorSelection((event) => {
        if (!this.snapshot(event.textEditor.document.uri) || displayMode(event.textEditor.document.uri) !== "inplace") return
        this.schedule(false)
      }),
      vscode.window.onDidChangeTextEditorVisibleRanges(() => {
        if (!this.painted.size && !vscode.window.visibleTextEditors.some((editor) => this.snapshot(editor.document.uri))) return
        this.schedule(false)
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (["editor.codeLens", "editor.fontSize", "editor.lineHeight", "editor.codeLensFontSize"].some((key) => event.affectsConfiguration(key))) {
          this.resolved.clear()
          this.render()
        }
      }),
      vscode.workspace.onDidCloseTextDocument((document) => {
        this.resolved.delete(document.uri.toString())
      })
    ]
  }

  private units(document: vscode.TextDocument, snapshot: BrowseSnapshot | undefined, ranges?: readonly { start: number; end: number }[]): readonly DisplayUnit[] {
    if (!snapshot || snapshot.version !== document.version) return []
    const tabSize = Number(vscode.workspace.getConfiguration("editor", document.uri).get("tabSize", 4))
    let cached = this.displayCache.get(snapshot)
    if (!cached || cached.version !== document.version || cached.tabSize !== tabSize) {
      const items = displayTranslations(document.getText(), snapshot.units)
        .map((unit) => {
          const position = document.positionAt(unit.start)
          const first = unit.text.split(/\r?\n/, 1)[0]
          const stripped = unit.format === "yaml" ? first.trimStart() : readingText(first, { ...unit.source, text: first })
          const index = first.indexOf(stripped)
          const prefix = document.lineAt(position.line).text.slice(0, position.character) + first.slice(0, stripped && index >= 0 ? index : (first.match(/^\s*/)?.[0].length ?? 0))
          const column = [...prefix].reduce((column, character) => (character === "\t" ? column + tabSize - (column % tabSize) : column + 1), 0)
          return { unit, text: readingText(unit.translation, unit.candidate ? unit : unit.source), column, nextLine: document.positionAt(unit.end).line + 1 }
        })
        .filter((item) => !!item.text)
      cached = { version: document.version, tabSize, items }
      this.displayCache.set(snapshot, cached)
    }
    if (!ranges) return cached.items
    return cached.items.filter(({ unit }) => {
      const bounds = unit.display ?? unit
      return ranges.some((range) => bounds.start <= range.end && bounds.end >= range.start)
    })
  }

  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    const snapshot = this.snapshot(document.uri)
    if (!snapshot || snapshot.version !== document.version || !snapshot.units.length) return []
    if (displayMode(document.uri) !== "contrast") return []
    const suppressed = this.suppressedLensLines.get(document)
    const lines = new Set(
      this.units(document, snapshot)
        .map((item) => item.nextLine)
        .filter((line) => line < document.lineCount && !suppressed?.has(line))
    )
    return [...lines].map((line) => new TranslationLens(document, document.version, line))
  }

  resolveCodeLens(lens: vscode.CodeLens, token: vscode.CancellationToken): vscode.CodeLens | undefined {
    if (!(lens instanceof TranslationLens) || token.isCancellationRequested || lens.document.isClosed || lens.document.version !== lens.version) return
    const line = lens.range.start.line
    if (this.suppressedLensLines.get(lens.document)?.has(line)) return
    const id = lens.document.uri.toString()
    const state = this.resolved.get(id)
    const resolved = state?.version === lens.version ? state : { version: lens.version, lines: new Set<number>() }
    resolved.lines.add(line)
    this.resolved.set(id, resolved)
    lens.command = { title: " ", command: "" }
    this.schedule(false)
    return lens
  }

  render(): void {
    this.schedule(true)
  }

  private paintVisibleEditors(): boolean {
    const visibleEditors = vscode.window.visibleTextEditors
    const visibleSet = new Set(visibleEditors)
    for (const editor of this.painted) if (!visibleSet.has(editor)) this.painted.delete(editor)
    const suppressed = new Map<vscode.TextDocument, Set<number>>()
    const views = visibleEditors.map((editor) => {
      const { document, visibleRanges } = editor
      const snapshot = this.snapshot(document.uri)
      const mode = snapshot || this.painted.has(editor) ? displayMode(document.uri) : "contrast"
      const foldedRows = new Set<number>()
      if (mode === "contrast" && snapshot?.units.length) {
        for (let index = 1; index < visibleRanges.length; index++) {
          const line = visibleRanges[index].start.line
          if (visibleRanges[index - 1].end.line + 1 < line) foldedRows.add(line)
        }
      }
      if (foldedRows.size) {
        const lines = suppressed.get(document) ?? new Set<number>()
        for (const line of foldedRows) lines.add(line)
        suppressed.set(document, lines)
      }
      return { editor, snapshot, mode, visibleRanges, foldedRows }
    })

    // CodeLenses are shared by all views of a document. Keep any row that a visible view still needs.
    for (const { editor, visibleRanges, foldedRows } of views) {
      const lines = suppressed.get(editor.document)
      if (!lines) continue
      for (const line of lines) {
        if (!foldedRows.has(line) && visibleRanges.some((range) => range.start.line <= line && line <= range.end.line)) lines.delete(line)
      }
      if (!lines.size) suppressed.delete(editor.document)
    }

    for (const [document, lines] of suppressed) {
      const resolved = this.resolved.get(document.uri.toString())
      for (const line of lines) resolved?.lines.delete(line)
    }

    const changed =
      this.suppressedLensLines.size !== suppressed.size ||
      [...suppressed].some(([document, lines]) => {
        const previous = this.suppressedLensLines.get(document)
        return previous?.size !== lines.size || [...lines].some((line) => !previous.has(line))
      })
    this.suppressedLensLines = suppressed
    for (const { editor, snapshot, mode, visibleRanges, foldedRows } of views) {
      if (!snapshot && !this.painted.has(editor)) continue
      this.paint(editor, snapshot, mode, visibleRanges, foldedRows)
    }
    return changed
  }

  private schedule(refreshLenses: boolean): void {
    if (this.disposed) return
    this.refreshLenses ||= refreshLenses
    if (this.timer !== undefined) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      const refresh = this.refreshLenses
      this.refreshLenses = false
      const foldingChanged = this.paintVisibleEditors()
      if (refresh || foldingChanged) this.changed.fire()
    }, 0)
  }

  edited(document: vscode.TextDocument, edits: readonly vscode.TextDocumentContentChangeEvent[]): void {
    const id = document.uri.toString()
    const previous = this.resolved.get(id)
    if (!previous) return
    const lines = new Set<number>()
    if (previous.version === document.version - 1) {
      for (const line of previous.lines) {
        if (edits.some((edit) => edit.range.start.line < line && (edit.range.end.line > line || (edit.range.end.line === line && edit.range.end.character > 0)))) continue
        let shifted = line
        for (const edit of edits) {
          if (edit.range.end.line <= line) shifted += (edit.text.match(/\n/g)?.length ?? 0) - (edit.range.end.line - edit.range.start.line)
        }
        lines.add(shifted)
      }
    }
    this.resolved.set(id, { version: document.version, lines })
  }

  private paint(
    editor: vscode.TextEditor,
    snapshot: BrowseSnapshot | undefined,
    mode: ReturnType<typeof displayMode>,
    visibleRanges: readonly vscode.Range[],
    foldedRows: ReadonlySet<number>
  ): void {
    const document = editor.document
    if (!document.lineCount) return
    const visible = visibleRanges.map((range) => ({
      start: document.offsetAt(range.start),
      end: document.offsetAt(document.lineAt(Math.min(range.end.line, document.lineCount - 1)).range.end)
    }))
    const lines =
      snapshot?.version === document.version
        ? [...new Set(snapshot.loading.filter((unit) => visible.some((range) => unit.end >= range.start && unit.end <= range.end)).map((unit) => document.positionAt(unit.end).line))]
        : []
    editor.setDecorations(
      this.loading,
      lines.map((line) => ({ range: new vscode.Range(editor.document.lineAt(line).range.end, editor.document.lineAt(line).range.end), hoverMessage: "正在翻译…" }))
    )
    // A contrast row can be visible while its source ends on the preceding line.
    const ranges = visibleRanges.map((range, index) => ({ start: document.offsetAt(new vscode.Position(Math.max(0, range.start.line - 1), 0)), end: visible[index].end }))
    const units = this.units(document, snapshot, ranges)
    if (mode === "inplace") {
      this.resolved.delete(editor.document.uri.toString())
      editor.setDecorations(this.contrast, [])
      editor.setDecorations(this.tail, [])
      const inplace = units.flatMap(({ unit }) => {
        const range = new vscode.Range(editor.document.positionAt(unit.start), editor.document.positionAt(unit.end))
        if (editor.selections.some((selection) => !!range.intersection(selection))) return []
        return [
          {
            range,
            hoverMessage: new vscode.MarkdownString().appendCodeblock(hoverTranslationText(unit.translation)),
            renderOptions: {
              before: {
                contentText: unit.kind === "string" ? readingText(unit.translation, unit.source) : translationDisplayText(unit.translation, unit.format).replace(/\s*\r?\n\s*/g, " ")
              }
            }
          }
        ]
      })
      editor.setDecorations(this.inplace, inplace)
      if (lines.length || inplace.length) this.painted.add(editor)
      else this.painted.delete(editor)
      return
    }
    editor.setDecorations(this.inplace, [])
    if (!vscode.workspace.getConfiguration("editor", editor.document.uri).get<boolean>("codeLens", true)) {
      editor.setDecorations(this.contrast, [])
      editor.setDecorations(this.tail, [])
      if (lines.length) this.painted.add(editor)
      else this.painted.delete(editor)
      return
    }
    if (!units.length) this.resolved.delete(editor.document.uri.toString())
    const resolved = this.resolved.get(editor.document.uri.toString())
    const rows = new Map<number, DisplayUnit[]>()
    for (const item of units) {
      const { nextLine } = item
      if (foldedRows.has(nextLine)) continue
      if (nextLine < editor.document.lineCount && (resolved?.version !== editor.document.version || !resolved.lines.has(nextLine))) continue
      const row = rows.get(nextLine) ?? []
      row.push(item)
      rows.set(nextLine, row)
    }
    const contrast: vscode.DecorationOptions[] = []
    const tail: vscode.DecorationOptions[] = []
    const end = editor.document.lineAt(editor.document.lineCount - 1).range.end
    for (const [line, row] of rows) {
      if (line > editor.document.lineCount) continue
      const hoverMessage = new vscode.MarkdownString().appendCodeblock(row.map((item) => hoverTranslationText(item.unit.translation)).join("\n\n"))
      const content = { contentText: row.map((item) => item.text).join(" · "), textDecoration: `none; transform: translateX(${row[0].column}ch);` }
      if (line < editor.document.lineCount) contrast.push({ range: new vscode.Range(line, 0, line, 0), hoverMessage, renderOptions: { before: content } })
      else tail.push({ range: new vscode.Range(end, end), hoverMessage, renderOptions: { after: content } })
    }
    editor.setDecorations(this.contrast, contrast)
    editor.setDecorations(this.tail, tail)
    if (lines.length || contrast.length || tail.length) this.painted.add(editor)
    else this.painted.delete(editor)
  }

  dispose(): void {
    this.disposed = true
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
    this.resolved.clear()
    this.painted.clear()
    this.suppressedLensLines.clear()
    this.contrast.dispose()
    this.tail.dispose()
    this.inplace.dispose()
    this.loading.dispose()
    this.changed.dispose()
    for (const subscription of this.subscriptions) subscription.dispose()
  }
}
