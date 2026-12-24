import * as vscode from "vscode"
import {
  autoEnabled,
  autoRules,
  diskCacheConfiguration,
  displayMode,
  getTranslationSettings,
  gitResource,
  hoverEnabled,
  isMarkdownDocument,
  languageSetting,
  profiles,
  uiActions
} from "./configuration.ts"
import { TranslationHover } from "../features/hover.ts"
import { MarkdownPreview } from "../features/preview.ts"
import { describeError } from "../model/diagnostics.ts"
import type { DocumentReader } from "./documents.ts"
import type { TranslationRuntime } from "./translations.ts"
import type { BrowseWorkspace } from "../features/browse/workspace.ts"
import type { BackgroundWorkspace } from "../features/background.ts"
import type { SourceReplacementAction } from "../features/replacement.ts"
import { emptyPreserveTerms } from "../documents/terms.ts"

export class Controls implements vscode.Disposable {
  private readonly status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100)
  private readonly subscriptions: vscode.Disposable[] = []
  private disposed = false
  private renderTimer: ReturnType<typeof setTimeout> | undefined
  constructor(
    private readonly documents: DocumentReader,
    private readonly translations: TranslationRuntime,
    private readonly browse: BrowseWorkspace,
    private readonly background: BackgroundWorkspace,
    private readonly hover: TranslationHover,
    private readonly preview: MarkdownPreview,
    private readonly replacement: SourceReplacementAction,
    private readonly retranslate: () => Promise<void>
  ) {
    const command = (id: string, action: (...args: unknown[]) => unknown) => this.subscriptions.push(vscode.commands.registerCommand("commentTranslatePlus." + id, action))
    const toggleBrowse = () => this.browse.toggle()
    command("browse.toggle", toggleBrowse)
    command("browse.toggle.active", toggleBrowse)
    command("translation.cancel", () => {
      const uri = vscode.window.activeTextEditor?.document.uri
      if (uri) {
        this.browse.cancel(uri)
        this.hover.cancel(uri, "user-cancelled")
        this.replacement.cancel(uri, "user-cancelled")
        this.preview.cancel(uri, "user-cancelled")
      }
      this.background.cancel("user-cancelled")
      return vscode.commands.executeCommand("editor.action.hideHover")
    })
    command("document.retranslate", () => this.retranslate())
    command("workspace.translate", () => this.background.translateAll())
    command("browse.retranslateBlock", () => this.browse.retranslateBlock())
    command("preview.retranslate", (value) => this.preview.retranslate(value))
    command("document.retry", () => {
      const document = vscode.window.activeTextEditor?.document
      if (document && this.documents.isExcluded(document)) return
      const uri = document?.uri
      if (uri) {
        this.browse.restart(uri)
        this.preview.update(uri)
      }
    })
    command("logging.show", () => this.translations.showErrors())
    command("cache.showUsage", () => this.showCacheUsage())
    command("cache.clearDisk", () => this.clearPersistentCache())
    command("replacement.translate", () => this.replacement.translateAndReplace())
    command("ui.showActions", () => this.actions())
    command("language.configure", () => this.setLanguages())
    command("service.selectProfile", () => this.selectProfile())
    command("browse.toggleDisplayMode", () => this.updateSetting("browse.displayMode", displayMode(vscode.window.activeTextEditor?.document.uri) === "contrast" ? "inplace" : "contrast"))
    command("hover.toggle", () => this.updateSetting("hover.enabled", !hoverEnabled()))
    command("auto.toggle", () => this.updateSetting("auto.enabled", !autoEnabled()))
    command("auto.excludeCurrentFile", () => this.addCurrentFileRule("exclude"))
    command("auto.includeCurrentFile", () => this.addCurrentFileRule("include"))
    command("preview.open", () => this.preview.open())
    command("ui.openSettings", () => vscode.commands.executeCommand("workbench.action.openSettings", "@ext:cattle-horse.vscode-comment-translate-plus"))
    this.subscriptions.push(this.translations.onDidChangeProgress(() => this.render()))

    this.status.name = "注释翻译+"
    this.status.command = "commentTranslatePlus.ui.showActions"
  }

  render(): void {
    if (this.disposed || this.renderTimer !== undefined) return
    this.renderTimer = setTimeout(() => {
      this.renderTimer = undefined
      this.updateStatus()
    }, 0)
  }

  private updateStatus(): void {
    if (this.disposed) return
    const document = vscode.window.activeTextEditor?.document
    const snapshot = document ? this.browse.inspect(document.uri) : undefined
    const progress = this.translations.progress(document?.uri)
    const supported = !!document && this.documents.supports(document)
    void vscode.commands.executeCommand("setContext", "commentTranslatePlus.supported", supported)
    void vscode.commands.executeCommand("setContext", "commentTranslatePlus.excluded", !!document && this.documents.isExcluded(document))
    void vscode.commands.executeCommand("setContext", "commentTranslatePlus.markdown", supported && isMarkdownDocument(document!))
    const browsing = snapshot?.scope === "document"
    void vscode.commands.executeCommand("setContext", "commentTranslatePlus.browse", browsing)
    const busy = this.translations.isWorking || this.background.isRunning
    if (!supported && !busy) {
      this.status.hide()
      return
    }
    let icon = browsing ? "eye" : "eye-closed"
    let suffix = ""
    let state = "未开启浏览"
    if (snapshot) {
      switch (snapshot.status) {
        case "planning":
          icon = "loading~spin"
          state = "准备翻译"
          break
        case "working":
          icon = "loading~spin"
          state = "翻译中"
          break
        case "ready":
          state = browsing ? "浏览就绪" : "局部译文就绪"
          break
        case "cancelled":
          suffix = " · 当前已取消"
          state = "已取消"
          break
        case "error":
          icon = "warning"
          suffix = snapshot.failedUnits.length ? " · 当前重试 " + snapshot.failedUnits.length : " · 当前异常"
          state = snapshot.failedUnits.length ? snapshot.failedUnits.length + " 项需重试" : "浏览异常"
          break
      }
    }
    let label = "配置翻译"
    const details = ["当前文件：剩余 " + progress.current + " 项", "注释翻译+：" + state]
    try {
      const settings = getTranslationSettings(document?.uri, emptyPreserveTerms)
      label = settings.targetLanguage
      details.push("配置：" + settings.name, "语言：" + (settings.sourceLanguage === "auto" ? "自动检测" : settings.sourceLanguage) + " → " + settings.targetLanguage)
    } catch {
      /* Incomplete settings must not send requests or interrupt opening a file. */
      icon = "warning"
      details.push("翻译配置不完整或无效，请检查设置。")
    }
    if (snapshot) {
      if (browsing) details.push("浏览范围：" + (snapshot.translationScope === "document" ? "全文" : "当前视口"))
      if (snapshot.total !== undefined) details.push("已处理：" + snapshot.units.length + "/" + snapshot.total)
      if (snapshot.failedUnits.length) details.push("需重试：" + snapshot.failedUnits.length + " 项")
      for (const code of snapshot.errors) details.push(describeError(code))
    }
    if (busy) {
      icon = "loading~spin"
    }
    if (progress.pending) suffix = " · 剩余 " + progress.pending
    details.push("", "全局剩余：" + progress.pending + " 项")
    if (busy && !progress.pending) details.push("全局任务仍在处理中。")
    details.push("点击打开操作菜单")
    this.status.text = "$(" + icon + ") " + label + suffix
    this.status.tooltip = details.join("\n")
    this.status.accessibilityInformation = { label: details.join("；") }
    this.status.show()
  }

  private async clearPersistentCache(): Promise<boolean> {
    if (this.disposed) return false
    try {
      await this.translations.clearPersistentCache()
      void vscode.window.showInformationMessage("已清空持久化缓存，当前内存译文仍保留。")
      return true
    } catch {
      void vscode.window.showErrorMessage("无法清空持久化缓存，请检查缓存目录的访问权限或稍后重试。")
      return false
    }
  }

  private async togglePersistentCache(): Promise<void> {
    if (this.disposed) return
    const uri = vscode.window.activeTextEditor?.document.uri
    const config = vscode.workspace.getConfiguration("commentTranslatePlus", uri)
    const target = vscode.workspace.workspaceFolders?.length ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global
    await config.update("cache.disk.enabled", !(diskCacheConfiguration()?.enabled ?? false), target)
    await this.translations.configureCache()
  }

  private async showCacheUsage(): Promise<void> {
    const size = (bytes: number) => {
      let value = bytes
      let unit = "B"
      if (bytes >= 1024 * 1024) {
        value /= 1024 * 1024
        unit = "MiB"
      } else if (bytes >= 1024) {
        value /= 1024
        unit = "KiB"
      }
      return value.toLocaleString("zh-CN", { maximumFractionDigits: 3 }) + " " + unit
    }
    while (!this.disposed) {
      const snapshot = this.translations.cacheSnapshot()
      const items: (vscode.QuickPickItem & { action?: "toggle" | "refresh" | "directory" | "settings" })[] = [
        {
          label: "持久化缓存",
          description: snapshot.state === "failed" ? "存储故障，仅使用内存缓存" : snapshot.state === "ready" ? "已开启" : "已关闭",
          action: "toggle"
        },
        {
          label: "缓存条目",
          description: snapshot.entries === undefined ? "无法读取" : `${snapshot.entries.toLocaleString("zh-CN")} / ${snapshot.maxEntries.toLocaleString("zh-CN")} 项`,
          action: "refresh"
        },
        {
          label: "缓存容量",
          description: snapshot.bytes === undefined ? "无法读取" : `${size(snapshot.bytes)} / ${size(snapshot.maxBytes)}（${((snapshot.bytes / snapshot.maxBytes) * 100).toFixed(1)}%）`,
          action: "refresh"
        },
        { label: "打开缓存目录", description: snapshot.directory, action: "directory" },
        { label: "打开缓存设置", action: "settings" }
      ]
      const selected = await vscode.window.showQuickPick(items, { title: "注释翻译+：缓存使用情况", placeHolder: "持久化缓存统计" })
      if (!selected || this.disposed) return
      if (selected.action === "toggle") {
        await this.togglePersistentCache()
        continue
      }
      if (selected.action === "refresh") continue
      if (selected.action === "settings") {
        await vscode.commands.executeCommand("workbench.action.openSettings", "@ext:cattle-horse.vscode-comment-translate-plus cache.disk")
        return
      }
      if (selected.action === "directory") {
        try {
          const directory = vscode.Uri.file(snapshot.directory)
          await vscode.workspace.fs.stat(directory)
          if (!(await vscode.env.openExternal(directory))) throw Error("无法打开缓存目录。")
        } catch (error) {
          void vscode.window.showWarningMessage(
            error instanceof vscode.FileSystemError && error.code === "FileNotFound" ? "缓存目录尚未创建。" : "无法打开缓存目录，请检查目录是否存在及访问权限。"
          )
        }
        return
      }
    }
  }

  private async updateSetting(key: string, value: unknown): Promise<void> {
    const target = vscode.workspace.workspaceFolders?.length ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global
    await vscode.workspace.getConfiguration("commentTranslatePlus", vscode.window.activeTextEditor?.document.uri).update(key, value, target)
  }

  private async actions(): Promise<void> {
    const document = vscode.window.activeTextEditor?.document
    const excluded = !!document && this.documents.isExcluded(document)
    const snapshot = document && !excluded ? this.browse.inspect(document.uri) : undefined
    const items = excluded
      ? []
      : [
          { label: "开启或关闭当前文档翻译浏览", command: "browse.toggle" },
          { label: "重新翻译当前块", command: "browse.retranslateBlock" }
        ]
    if (snapshot || this.background.isRunning || this.translations.isWorking)
      items.push({
        label: !this.background.isRunning && snapshot?.status === "cancelled" ? "继续翻译" : "取消进行中的翻译",
        command: "translation.cancel"
      })
    if (snapshot) items.push({ label: "重新翻译当前文件", command: "document.retranslate" }, { label: "重试失败批次", command: "document.retry" })
    items.push({ label: "后台翻译所有文件", command: "workspace.translate" })
    if (!excluded) items.push({ label: "翻译并替换", command: "replacement.translate" })
    items.push(
      { label: "添加保留词", command: "terms.add" },
      { label: "源语言与目标语言", command: "language.configure" },
      { label: "选择翻译配置", command: "service.selectProfile" },
      { label: "切换译文布局（对照 / 占位）", command: "browse.toggleDisplayMode" },
      { label: "开启 / 关闭悬停翻译", command: "hover.toggle" },
      { label: "开启 / 关闭工作区自动注释浏览", command: "auto.toggle" },
      { label: "添加当前文件到自动翻译排除规则", command: "auto.excludeCurrentFile" },
      { label: "添加当前文件到自动翻译包含规则", command: "auto.includeCurrentFile" }
    )
    if (document && !excluded && isMarkdownDocument(document)) items.push({ label: "打开 Markdown 翻译预览", command: "preview.open" })
    items.push(
      { label: "查看缓存使用情况", command: "cache.showUsage" },
      { label: "清空持久化缓存", command: "cache.clearDisk" },
      { label: "扩展设置", command: "ui.openSettings" },
      { label: "查看日志与错误", command: "logging.show" }
    )
    const configured = uiActions(
      vscode.window.activeTextEditor?.document.uri,
      items.map((item) => item.command)
    )
    if (!Array.isArray(configured)) {
      void vscode.window.showErrorMessage("commentTranslatePlus.ui.actions 必须是操作 ID 数组。")
      return
    }
    const ordered = [...new Set(configured)].flatMap((id) => {
      const item = items.find((item) => item.command === id)
      return item ? [item] : []
    })
    const selected = await vscode.window.showQuickPick(ordered, {
      title: "注释翻译+",
      placeHolder: "当前文档的翻译操作"
    })
    if (selected) {
      const command = selected.command === "translation.cancel" && !this.background.isRunning && snapshot?.status === "cancelled" ? "document.retry" : selected.command
      await vscode.commands.executeCommand("commentTranslatePlus." + command)
    }
  }

  private async addCurrentFileRule(kind: "include" | "exclude"): Promise<void> {
    const group = vscode.window.tabGroups.activeTabGroup
    const input = group.activeTab?.input
    const editor = vscode.window.activeTextEditor
    // A diff owns its modified path even when the original has focus. Embedded
    // merge panes expose their focused document through the stable editor API.
    let uri: vscode.Uri | undefined
    if (input instanceof vscode.TabInputTextDiff) uri = input.modified
    else if (input instanceof vscode.TabInputText) uri = input.uri
    else if (editor && (editor.viewColumn === undefined || editor.viewColumn === group.viewColumn)) uri = editor.document.uri
    const resource = uri && (uri.scheme === "git" || uri.scheme === "git-graph" ? gitResource(uri)?.uri : uri)
    const folder = resource && vscode.workspace.getWorkspaceFolder(resource)
    if (!resource || !folder) {
      void vscode.window.showWarningMessage("请先打开工作区内的文件，再添加自动翻译规则。")
      return
    }
    const pattern = vscode.workspace.asRelativePath(resource, false).replace(/[[\]*?{}]/g, (character) => "[" + character + "]")
    const config = vscode.workspace.getConfiguration("commentTranslatePlus", resource)
    const key = "auto." + kind
    const rules = autoRules(kind, resource)
    const label = kind === "include" ? "包含" : "排除"
    const note = kind === "include" ? "；仍遵循自动翻译开关、排除规则和手动阅读状态" : ""
    if (rules.includes(pattern)) {
      void vscode.window.showInformationMessage("自动翻译" + label + "规则已存在：" + pattern + note)
      return
    }
    try {
      await config.update(key, [...rules, pattern], vscode.ConfigurationTarget.WorkspaceFolder)
      void vscode.window.showInformationMessage("已添加当前文件到自动翻译" + label + "规则：" + pattern + note)
    } catch (error) {
      void vscode.window.showErrorMessage("无法保存自动翻译规则：" + (error instanceof Error ? error.message : String(error)))
    }
  }

  private async selectProfile(): Promise<void> {
    const selected = await vscode.window.showQuickPick(
      profiles(vscode.window.activeTextEditor?.document.uri).map((profile) => ({
        label: profile.name,
        description: profile.provider + (profile.model ? " · " + profile.model : ""),
        id: profile.id
      })),
      { title: "选择翻译配置" }
    )
    if (selected) await this.updateSetting("service.activeProfile", selected.id)
  }

  private async setLanguages(): Promise<void> {
    const uri = vscode.window.activeTextEditor?.document.uri
    const selected = await vscode.window.showQuickPick(
      [
        {
          label: "源语言",
          key: "language.source" as const,
          fallback: "auto",
          prompt: "例如 en、zh-CN；auto 或留空自动识别。"
        },
        {
          label: "目标语言",
          key: "language.target" as const,
          fallback: "",
          prompt: "例如 zh-CN、en；留空使用 VS Code 界面语言。"
        }
      ],
      { title: "选择要修改的语言" }
    )
    if (!selected) return
    const value = await vscode.window.showInputBox({
      title: selected.label,
      prompt: selected.prompt,
      value: languageSetting(selected.key, selected.fallback, uri)
    })
    if (value !== undefined) await this.updateSetting(selected.key, value.trim())
  }

  dispose(): void {
    this.disposed = true
    if (this.renderTimer !== undefined) clearTimeout(this.renderTimer)
    for (const subscription of this.subscriptions) subscription.dispose()
    this.status.dispose()
  }
}
