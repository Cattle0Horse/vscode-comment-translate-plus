import * as vscode from "vscode"
import { resolve } from "node:path"
import { loggingConfiguration } from "./configuration.ts"
import { TranslationLog } from "./logging.ts"
import type { LogLevel } from "./logging.ts"
import { FileLog } from "./fileLog.ts"
import { ParseFailure, TranslationFailure, describeError } from "../model/diagnostics.ts"
import type { TranslationEvent } from "../model/events.ts"
import type { TranslationInput } from "../model/translation.ts"
import type { TranslationSettings } from "./configuration.ts"
import { resolveResourceUrl } from "../documents/resourcePaths.ts"

/** Owns the output panel, JSONL file log, and redacted diagnostic reporting. */
export class HostLogger implements vscode.Disposable {
  private readonly output = vscode.window.createOutputChannel("注释翻译+")
  private readonly fileLog = new FileLog(() => {
    const message = "无法写入日志文件，已停止向该文件写入；输出面板仍可使用。请检查路径及权限，修改 logging.file 后重试。"
    this.output.appendLine("[" + new Date().toISOString() + "] [ERROR] " + message)
    if (!this.disposed) void vscode.window.showWarningMessage(message)
  })
  private readonly log = new TranslationLog((entry) => this.output.appendLine(entry))
  private disposed = false

  constructor(private readonly home?: string) {}

  get detailsEnabled(): boolean {
    return this.log.detailsEnabled || this.fileLog.enabled
  }

  configure(): void {
    if (this.disposed) return
    const { level, details, file } = loggingConfiguration()
    try {
      this.log.configure(level, details)
    } catch {
      this.diagnostic("error", "logLevel 必须是 info、warning 或 error，logDetails 必须为布尔值。")
    }
    if (typeof file !== "string" || file.includes("\0")) {
      this.diagnostic("error", "logging.file 必须是有效的本地文件路径字符串，留空关闭文件日志。")
      return
    }
    try {
      let path: string | undefined
      if (file.trim()) {
        const workspace = vscode.workspace.workspaceFolders?.[0]?.uri.toString()
        const url = resolveResourceUrl(file, workspace, this.home)
        if (url.protocol !== "file:") throw Error("log-file-not-local")
        path = vscode.Uri.parse(url.href).fsPath
      }
      this.fileLog.configure(path)
    } catch {
      this.diagnostic("error", "logging.file 路径无效，请使用本地绝对路径、~/、工作区相对路径或 file URI。继续使用上次有效路径。")
    }
  }

  isLogFile(uri: vscode.Uri): boolean {
    if (uri.scheme !== "file" || !this.fileLog.path) return false
    const path = resolve(uri.fsPath)
    return process.platform === "win32" ? path.toLowerCase() === this.fileLog.path.toLowerCase() : path === this.fileLog.path
  }

  showErrors(): void {
    this.log.resetReferences()
    this.output.show(true)
  }

  diagnostic(level: LogLevel, message: string, detail: object = {}): void {
    this.log.write(level, message)
    this.fileLog.record({ kind: "diagnostic", level, message, ...detail })
  }

  diagnose(error: unknown, uri?: vscode.Uri): string {
    const message = error instanceof Error ? error.message : ""
    const code = /^[a-z][a-z0-9-]+$/.test(message) ? message : "translation-failed"
    let location = uri ? vscode.workspace.asRelativePath(uri, false) : ""
    if (uri && error instanceof ParseFailure) {
      const document = vscode.workspace.textDocuments.find((document) => document.uri.toString() === uri.toString())
      const position = document?.positionAt(error.diagnostic.range.start)
      if (position) location += ":" + (position.line + 1) + ":" + (position.character + 1)
    }
    if (!(error instanceof TranslationFailure && error.reported))
      this.diagnostic("error", (location ? location + "：" : "") + describeError(code) + "（" + code + "）", {
        code,
        file: uri?.toString(),
        diagnostic: error instanceof ParseFailure ? error.diagnostic : undefined
      })
    return code
  }

  reused(
    event: { readonly kind: "cache" | "pending"; readonly count: number; readonly total: number },
    document: vscode.TextDocument,
    version: number,
    settings: TranslationSettings
  ): void {
    this.log.reused(event, vscode.workspace.asRelativePath(document.uri), settings.apiKey)
    this.fileLog.record({ ...event, file: document.uri.toString(), documentVersion: version, profileId: settings.profileId }, [settings.apiKey])
  }

  record(event: TranslationEvent, settings: TranslationSettings, document: vscode.TextDocument, version: number, input: TranslationInput, sensitiveValues: readonly string[]): void {
    if (this.disposed) return
    const secrets = [settings.apiKey, ...sensitiveValues]
    this.fileLog.record(
      {
        ...event,
        ...(event.kind === "start" ? { units: input.units } : {}),
        file: document.uri.toString(),
        documentVersion: version,
        languageId: document.languageId,
        profileId: settings.profileId,
        provider: settings.provider,
        model: settings.model,
        sourceLanguage: settings.sourceLanguage,
        targetLanguage: settings.targetLanguage
      },
      secrets
    )
    const file = vscode.workspace.asRelativePath(document.uri, false)
    this.log.record(event, {
      file,
      name: settings.name,
      model: settings.model || settings.provider,
      targetLanguage: settings.targetLanguage,
      apiKey: settings.apiKey,
      sensitiveValues: secrets,
      position: (offset) => {
        const position = document.positionAt(offset)
        return file + ":" + (position.line + 1) + ":" + (position.character + 1)
      }
    })
  }

  async close(): Promise<void> {
    this.disposed = true
    this.log.resetReferences()
    await this.fileLog.close()
    this.output.dispose()
  }

  dispose(): void {
    void this.close()
  }
}
