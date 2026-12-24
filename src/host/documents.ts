import { extractCode } from "../documents/code.ts"
import * as vscode from "vscode"
import { isMarkdownDocument, isYamlDocument } from "./configuration.ts"
import { GrammarExtractor } from "./grammars.ts"
import { parseMarkdownWithCode } from "../documents/markdown.ts"
import { parseYaml } from "../documents/yaml.ts"
import type { ParsedDocument, TextUnit } from "../model/document.ts"
import { prepareSelection } from "../documents/selection.ts"
import { CodeTokenizer } from "../documents/tokenization.ts"
import { sourceTokens } from "../documents/tokenization.ts"
import { identifierUnit } from "../documents/identifiers.ts"
import { ParseFailure } from "../model/diagnostics.ts"
import { maskGitConflictMarkers } from "../documents/git-conflicts.ts"

interface TokenizationContext {
  readonly previous: ReadonlyMap<string, CodeTokenizer>
  readonly next: Map<string, CodeTokenizer>
}

const maxCachedDocuments = 32

export class DocumentReader implements vscode.Disposable {
  readonly grammar: GrammarExtractor
  private readonly parsed = new Map<string, { version: number; promise: Promise<ParsedDocument> }>()
  private readonly tokenized = new Map<string, ReadonlyMap<string, CodeTokenizer>>()
  constructor(
    extensionUri: vscode.Uri,
    private readonly outputPrefix: string,
    private readonly isLogFile: (uri: vscode.Uri) => boolean
  ) {
    this.grammar = new GrammarExtractor(extensionUri)
  }

  supports(document: vscode.TextDocument): boolean {
    return !this.isExcluded(document) && (isMarkdownDocument(document) || isYamlDocument(document) || this.grammar.supports(document.languageId))
  }

  isExcluded(document: vscode.TextDocument): boolean {
    if (this.isOwnOutput(document)) return true
    const uri = document.uri.toString()
    // Merge panes are embedded editors. Their tab is not a stable text/diff
    // input; do not depend on the proposed TabInputTextMerge API or URI schemes.
    return vscode.window.visibleTextEditors.some((editor) => {
      if (editor.document !== document) return false
      const groups = vscode.window.tabGroups.all
      if (editor.viewColumn !== undefined) {
        const tab = groups.find((group) => group.viewColumn === editor.viewColumn)?.activeTab
        return !!tab && !(tab.input instanceof vscode.TabInputText) && !(tab.input instanceof vscode.TabInputTextDiff)
      }
      const diff = groups.some((group) => {
        const input = group.activeTab?.input
        return input instanceof vscode.TabInputTextDiff && (input.original.toString() === uri || input.modified.toString() === uri)
      })
      return !diff && groups.some(({ activeTab }) => activeTab && !(activeTab.input instanceof vscode.TabInputText) && !(activeTab.input instanceof vscode.TabInputTextDiff))
    })
  }

  isOwnOutput(document: vscode.TextDocument): boolean {
    return (document.uri.scheme === "output" && document.uri.path.startsWith(this.outputPrefix)) || this.isLogFile(document.uri)
  }

  async parseSource(
    source: string,
    language: string,
    checkCurrent: () => void = () => {},
    tokenization: TokenizationContext = { previous: new Map(), next: new Map() },
    path = "root"
  ): Promise<ParsedDocument> {
    checkCurrent()
    const maskedSource = maskGitConflictMarkers(source)
    if (maskedSource !== source) {
      const parsed = await this.parseSource(maskedSource, language, checkCurrent, tokenization, path)
      const errors = [...parsed.errors]
      // A multiline comment/string or display row may span a marker. Its ownership
      // is ambiguous: retain that source rather than translate a masked surrogate.
      const groups = parsed.groups.flatMap((group) => {
        const units: TextUnit[] = []
        for (const unit of group.units) {
          const range = unit.display ?? unit
          if (unit.text !== source.slice(unit.start, unit.end) || source.slice(range.start, range.end) !== maskedSource.slice(range.start, range.end)) {
            errors.push({ code: "git-conflict-unit-ambiguous", kind: "syntax", language, range })
            continue
          }
          units.push({
            ...unit,
            reference: unit.reference?.map((reference) => (reference.range ? { ...reference, text: source.slice(reference.range.start, reference.range.end) } : reference))
          })
        }
        return units.length ? [{ ...group, units }] : []
      })
      return { ...parsed, source, groups, errors }
    }
    language = this.grammar.languageId(language)
    if (["markdown", "md", "skill", "prompt", "instructions", "chatagent"].includes(language)) {
      let fence = 0
      return parseMarkdownWithCode(
        source,
        (text, language) => this.parseSource(text, language, checkCurrent, tokenization, path + "/" + fence++),
        (language) => this.grammar.languageId(language)
      )
    }
    const parsed = language === "yaml" || language === "yml" ? parseYaml(source) : undefined
    if (parsed?.errors.length || !this.grammar.supports(language)) return parsed ?? { source, groups: [], errors: [] }
    try {
      const grammar = await this.grammar.load(language)
      checkCurrent()
      const key = path + ":" + language
      const previous = tokenization.previous.get(key)
      const tokenizer = previous?.grammar === grammar ? previous : new CodeTokenizer(grammar)
      const units = (await extractCode(source, language, tokenizer, checkCurrent)).filter((unit) => !parsed || unit.kind === "comment")
      tokenization.next.set(key, tokenizer)
      return { source, groups: [...(parsed?.groups ?? []), ...units.map((unit) => ({ start: unit.start, end: unit.end, units: [unit] }))].sort((a, b) => a.start - b.start), errors: [] }
    } catch (error) {
      checkCurrent()
      if (error instanceof ParseFailure) return { source, groups: parsed?.groups ?? [], errors: [error.diagnostic] }
      if (error instanceof Error && error.message === "language-grammar-unavailable")
        return { source, groups: parsed?.groups ?? [], errors: [{ code: "language-grammar-unavailable", kind: "grammar", language, range: { start: 0, end: source.length } }] }
      throw error
    }
  }

  async parse(document: vscode.TextDocument, allCode = false, options?: { readonly cache: boolean; readonly signal: AbortSignal }): Promise<ParsedDocument> {
    if (this.isExcluded(document)) return { source: document.getText(), groups: [], errors: [] }
    let parsed: ParsedDocument
    if (options?.cache === false) {
      const version = document.version
      const checkCurrent = () => {
        options.signal.throwIfAborted()
        if (document.isClosed || document.version !== version) throw Error("document-stale")
      }
      parsed = await this.parseSource(document.getText(), isMarkdownDocument(document) ? "markdown" : document.languageId, checkCurrent)
      checkCurrent()
    } else {
      const id = document.uri.toString()
      const version = document.version
      let existing = this.parsed.get(id)
      if (existing?.version === version) {
        this.parsed.delete(id)
        this.parsed.set(id, existing)
        const cachedTokens = this.tokenized.get(id)
        if (cachedTokens) {
          this.tokenized.delete(id)
          this.tokenized.set(id, cachedTokens)
        }
      } else {
        const checkCurrent = () => {
          if (document.isClosed || document.version !== version || this.parsed.get(id)?.promise !== promise) throw Error("document-stale")
        }
        const tokenization = { previous: this.tokenized.get(id) ?? new Map<string, CodeTokenizer>(), next: new Map<string, CodeTokenizer>() }
        const source = document.getText()
        const language = isMarkdownDocument(document) ? "markdown" : document.languageId
        const promise = Promise.resolve()
          .then(() => this.parseSource(source, language, checkCurrent, tokenization))
          .then((parsed) => {
            checkCurrent()
            this.tokenized.delete(id)
            this.tokenized.set(id, tokenization.next)
            this.pruneCaches()
            return parsed
          })
        void promise.catch(() => {
          if (this.parsed.get(id)?.promise === promise) this.parsed.delete(id)
        })
        existing = { version, promise }
        this.parsed.delete(id)
        this.parsed.set(id, existing)
        this.pruneCaches()
      }
      parsed = await existing.promise
      if (this.parsed.get(id) !== existing || document.isClosed || document.version !== version) throw Error("document-stale")
    }
    if (allCode) return parsed
    const config = vscode.workspace.getConfiguration("commentTranslatePlus", document.uri)
    return {
      ...parsed,
      groups: parsed.groups
        .map((group) => ({
          ...group,
          units: group.units.filter((unit) => !unit.kind || config.get<boolean>("browse." + (unit.kind === "comment" ? "comments" : "strings"), unit.kind === "comment"))
        }))
        .filter((group) => group.units.length)
    }
  }

  async target(document: vscode.TextDocument, offset: number) {
    if (!this.supports(document)) return
    const parsed = await this.parse(document, true)
    if (isYamlDocument(document) && parsed.errors.length) return
    return parsed.groups.flatMap((group) => group.units).find((unit) => unit.start <= offset && offset < unit.end)
  }

  selection(document: vscode.TextDocument, range: vscode.Range) {
    const start = document.offsetAt(range.start)
    const end = document.offsetAt(range.end)
    return prepareSelection(document.getText(), start, end, isMarkdownDocument(document) ? "markdown" : "text", document.languageId)
  }

  async identifier(document: vscode.TextDocument, offset: number): Promise<TextUnit | undefined> {
    if (!this.supports(document) || isMarkdownDocument(document) || isYamlDocument(document)) return
    const version = document.version
    await this.parse(document, true)
    const tokenizer = this.tokenized.get(document.uri.toString())?.get("root:" + this.grammar.languageId(document.languageId))
    if (!tokenizer) return
    const source = document.getText()
    const checkCurrent = () => {
      if (document.isClosed || document.version !== version) throw Error("document-stale")
    }
    const lines = await tokenizer.tokenize(source, document.languageId, checkCurrent)
    checkCurrent()
    return identifierUnit(source, offset, document.languageId, sourceTokens(source, lines))
  }

  private pruneCaches(): void {
    if (this.parsed.size <= maxCachedDocuments && this.tokenized.size <= maxCachedDocuments) return
    const visible = new Set(vscode.window.visibleTextEditors.map((editor) => editor.document.uri.toString()))
    for (const cache of [this.parsed, this.tokenized]) {
      if (cache.size <= maxCachedDocuments) continue
      for (const key of cache.keys()) {
        if (cache.size <= maxCachedDocuments) break
        if (!visible.has(key)) cache.delete(key)
      }
    }
  }

  invalidate(uri: vscode.Uri, options?: { readonly retainTokenization: boolean }): Promise<ParsedDocument | undefined> | undefined {
    const id = uri.toString()
    const previous = this.parsed.get(id)
    this.parsed.delete(id)
    if (!options?.retainTokenization) this.tokenized.delete(id)
    return previous?.promise.catch(() => undefined)
  }

  clear(): void {
    this.parsed.clear()
    this.tokenized.clear()
  }

  dispose(): void {
    this.clear()
    this.grammar.dispose()
  }
}
