import * as vscode from "vscode"
import * as path from "node:path"
import { validateService, serviceIdentity, readRequestPolicy, requestPolicyConfigurationKeys } from "../translation/settings.ts"
import { getProvider } from "../translation/providers/index.ts"
import { defaultLanguageNames } from "../translation/providers/prompts.ts"
import type { ServiceSettings } from "../translation/settings.ts"
import type { BrowseTranslationScope, PreserveTerms } from "../model/translation.ts"

export interface TranslationProfile {
  readonly id: string
  readonly name: string
  readonly provider: string
  readonly apiUrl: string
  readonly model: string
  readonly systemPrompt: string
  readonly userPrompt: string
  readonly languageNames: Readonly<Record<string, string>>
  readonly apiKey: string
}

export interface TranslationSettings extends ServiceSettings {
  readonly profileId: string
  readonly name: string
  readonly identity: string
  readonly maxConcurrentRequests: number
  readonly rate: number
}

export function profiles(uri?: vscode.Uri): TranslationProfile[] {
  const values = vscode.workspace.getConfiguration("commentTranslatePlus", uri).get<unknown>("service.profiles", [])
  if (!Array.isArray(values)) throw Error("service.profiles 必须是翻译配置数组。")
  const ids = new Set<string>()
  return values.map((value: unknown) => {
    if (!value || typeof value !== "object") throw Error("翻译配置必须是对象。")
    const input = value as Record<string, unknown>
    const id = typeof input.id === "string" ? input.id.trim() : ""
    if (!id || ids.has(id)) throw Error("翻译配置 ID 必须非空且唯一。")
    ids.add(id)
    const provider = input.provider
    if (typeof provider !== "string") throw Error("翻译服务必须是有效的适配器 ID。")
    const adapter = getProvider(provider)
    const apiUrl = input.apiUrl === undefined ? adapter.defaultApiUrl : input.apiUrl
    if (
      typeof apiUrl !== "string" ||
      (input.model !== undefined && typeof input.model !== "string") ||
      (input.systemPrompt !== undefined && typeof input.systemPrompt !== "string") ||
      (input.userPrompt !== undefined && typeof input.userPrompt !== "string") ||
      (input.name !== undefined && typeof input.name !== "string") ||
      (input.apiKey !== undefined && typeof input.apiKey !== "string")
    )
      throw Error("翻译地址、模型、提示词、名称和密钥必须是字符串。")
    const names = input.languageNames === undefined ? {} : input.languageNames
    if (!names || typeof names !== "object" || Array.isArray(names) || Object.entries(names).some(([code, name]) => !code.trim() || typeof name !== "string" || !name.trim()))
      throw Error("languageNames 必须是非空语言代码到名称的映射。")
    const languageNames = Object.fromEntries(Object.entries({ ...defaultLanguageNames, ...names }).sort(([a], [b]) => a.localeCompare(b))) as Record<string, string>
    return {
      id,
      name: typeof input.name === "string" ? input.name : id,
      provider,
      apiUrl: apiUrl.trim(),
      model: typeof input.model === "string" ? input.model.trim() : "",
      systemPrompt: typeof input.systemPrompt === "string" ? input.systemPrompt : (adapter.defaultPrompts?.system ?? ""),
      userPrompt: typeof input.userPrompt === "string" ? input.userPrompt : (adapter.defaultPrompts?.user ?? ""),
      languageNames,
      apiKey: typeof input.apiKey === "string" ? input.apiKey.trim() : ""
    }
  })
}

export function getTranslationSettings(uri: vscode.Uri | undefined, preserveTerms: PreserveTerms): TranslationSettings {
  const config = vscode.workspace.getConfiguration("commentTranslatePlus", uri)
  const list = profiles(uri)
  const active = config.get<string>("service.activeProfile", "") || list[0]?.id
  const profile = list.find((item) => item.id === active)
  if (!profile) throw Error("请配置 commentTranslatePlus.service.profiles，并选择有效的 activeProfile。")

  function text(key: string, fallback: string): string {
    const value = config.get<unknown>(key, fallback)
    if (typeof value !== "string") throw Error("语言设置必须是字符串。")
    return value.trim()
  }

  function integer(key: string, fallback: number, min: number, max: number): number {
    const value = config.get<number>(key, fallback)
    if (!Number.isInteger(value) || value < min || value > max) throw Error("请求限制必须是设置范围内的整数。")
    return value
  }

  const skipSameLanguage = config.get<unknown>("language.skipSameLanguage", true)
  if (typeof skipSameLanguage !== "boolean") throw Error("skipSameLanguage 必须是布尔值。")
  const settings = {
    ...profile,
    profileId: profile.id,
    sourceLanguage: text("language.source", "auto") || "auto",
    targetLanguage: text("language.target", "") || vscode.env.language,
    preserveTerms,
    skipSameLanguage,
    ...readRequestPolicy((key, fallback) => config.get<unknown>(key, fallback)),
    rate: integer("request.maxPerSecond", 2, 1, 100),
    maxConcurrentRequests: integer("request.maxConcurrent", 2, 1, 20)
  }
  try {
    validateService(settings)
  } catch {
    throw Error("翻译配置无效，请检查完整 HTTP/HTTPS 地址、模型和语言。")
  }
  return {
    ...settings,
    identity: serviceIdentity(settings)
  }
}

export function isMarkdownDocument(document: vscode.TextDocument): boolean {
  return ["markdown", "skill", "prompt", "instructions", "chatagent"].includes(document.languageId) || /(?:^|\/)SKILL\.md$/i.test(document.uri.path)
}

export function isYamlDocument(document: vscode.TextDocument): boolean {
  return document.languageId === "yaml"
}

export const configurationGroups = {
  cache: ["cache.disk.enabled", "cache.disk.maxEntries", "cache.disk.maxSizeMB"],
  logging: ["logging.level", "logging.details", "logging.file"],
  syntax: ["browse.comments", "browse.strings"],
  processing: [
    "service.profiles",
    "service.activeProfile",
    "language.source",
    "language.target",
    "terms.sources",
    "language.skipSameLanguage",
    "browse.comments",
    "browse.strings",
    ...requestPolicyConfigurationKeys,
    "request.maxPerSecond",
    "request.maxConcurrent"
  ]
} as const

export function affectsConfigurationGroup(event: vscode.ConfigurationChangeEvent, group: keyof typeof configurationGroups): boolean {
  return configurationGroups[group].some((key) => event.affectsConfiguration("commentTranslatePlus." + key))
}

export function editDebounceMs(uri?: vscode.Uri): number {
  const value = vscode.workspace.getConfiguration("commentTranslatePlus", uri).get<unknown>("translation.editDebounceMs", 1000)
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 60000 ? value : 1000
}

export function diskCacheConfiguration(): { readonly enabled: boolean; readonly maxEntries: number; readonly maxBytes: number } | undefined {
  const config = vscode.workspace.getConfiguration("commentTranslatePlus")
  const enabled = config.get<unknown>("cache.disk.enabled", false)
  const maxEntries = config.get<unknown>("cache.disk.maxEntries", 100000)
  const maxSize = config.get<unknown>("cache.disk.maxSizeMB", 20)
  if (
    typeof enabled !== "boolean" ||
    typeof maxEntries !== "number" ||
    !Number.isInteger(maxEntries) ||
    maxEntries < 1000 ||
    typeof maxSize !== "number" ||
    !Number.isInteger(maxSize) ||
    maxSize < 1 ||
    maxSize > 1024
  )
    return undefined
  return { enabled, maxEntries, maxBytes: maxSize * 1024 * 1024 }
}

export function loggingConfiguration(): { readonly level: unknown; readonly details: unknown; readonly file: unknown } {
  const config = vscode.workspace.getConfiguration("commentTranslatePlus")
  return {
    level: config.get<unknown>("logging.level", "info"),
    details: config.get<unknown>("logging.details", false),
    file: config.get<unknown>("logging.file", "")
  }
}

export function hoverConfiguration(uri?: vscode.Uri) {
  const config = vscode.workspace.getConfiguration("commentTranslatePlus", uri)
  return {
    enabled: config.get<boolean>("hover.enabled", true),
    selection: config.get<boolean>("hover.selection", true),
    comments: config.get<boolean>("hover.comments", true),
    strings: config.get<boolean>("hover.strings", false),
    identifiers: config.get<boolean>("hover.identifiers", true),
    documentation: config.get<boolean>("hover.documentation", true),
    nearCursor: config.get<boolean>("hover.nearCursor", true)
  }
}

export function browseCodeConfiguration(uri?: vscode.Uri): { readonly comments: boolean; readonly strings: boolean } {
  const config = vscode.workspace.getConfiguration("commentTranslatePlus", uri)
  return {
    comments: config.get<boolean>("browse.comments", true),
    strings: config.get<boolean>("browse.strings", false)
  }
}

export function autoFilePatterns(uri?: vscode.Uri): { readonly include: string[]; readonly exclude: string[] } {
  const config = vscode.workspace.getConfiguration("commentTranslatePlus", uri)
  const include = config.get<string[]>("auto.include", ["**/*"])
  const configured = config.get<unknown>("auto.exclude", [])
  return {
    include,
    exclude: Array.isArray(configured) ? configured.filter((value): value is string => typeof value === "string" && value.length > 0) : []
  }
}

export function termSourcesSnapshot(uri?: vscode.Uri) {
  const config = vscode.workspace.getConfiguration("commentTranslatePlus", uri)
  return {
    values: config.get<unknown>("terms.sources"),
    inspected: config.inspect<readonly string[]>("terms.sources")
  }
}

export function termRefreshSeconds(): unknown {
  return vscode.workspace.getConfiguration("commentTranslatePlus").get<unknown>("terms.refreshSeconds", 900)
}

export function termWriteFile(uri?: vscode.Uri): unknown {
  return vscode.workspace.getConfiguration("commentTranslatePlus", uri).get<unknown>("terms.writeFile")
}

export function uiActions(uri: vscode.Uri | undefined, fallback: readonly string[]): unknown {
  return vscode.workspace.getConfiguration("commentTranslatePlus", uri).get<unknown>("ui.actions", fallback)
}

export function languageSetting(key: "language.source" | "language.target", fallback: string, uri?: vscode.Uri): string {
  return vscode.workspace.getConfiguration("commentTranslatePlus", uri).get<string>(key, fallback)
}

export function hoverEnabled(uri?: vscode.Uri): boolean {
  return vscode.workspace.getConfiguration("commentTranslatePlus", uri).get<boolean>("hover.enabled", true)
}

export function autoEnabled(uri?: vscode.Uri): boolean {
  return vscode.workspace.getConfiguration("commentTranslatePlus", uri).get<boolean>("auto.enabled", false)
}

export function autoRules(kind: "include" | "exclude", resource: vscode.Uri): string[] {
  const config = vscode.workspace.getConfiguration("commentTranslatePlus", resource)
  const key = "auto." + kind
  const configured = config.inspect<string[]>(key)
  return kind === "include" ? (configured?.workspaceFolderValue ?? configured?.workspaceValue ?? configured?.globalValue ?? []) : config.get<string[]>(key, [])
}

export function displayMode(uri?: vscode.Uri): "contrast" | "inplace" {
  return vscode.workspace.getConfiguration("commentTranslatePlus", uri).get<string>("browse.displayMode", "contrast") === "inplace" ? "inplace" : "contrast"
}

export function browseTranslationScope(uri: vscode.Uri): BrowseTranslationScope {
  return vscode.workspace.getConfiguration("commentTranslatePlus", uri).get<string>("browse.translationScope", "viewport") === "document" ? "document" : "viewport"
}

export function automatic(document: vscode.TextDocument): boolean {
  let resource = document.uri
  if (resource.scheme === "git") resource = gitResource(resource)?.uri ?? resource
  let folder = vscode.workspace.getWorkspaceFolder(resource)
  if (!folder && document.uri.scheme !== "git") {
    for (const tab of vscode.window.tabGroups.all.flatMap((group) => group.tabs)) {
      if (!(tab.input instanceof vscode.TabInputTextDiff)) continue
      const { original, modified } = tab.input
      const peer = original.toString() === document.uri.toString() ? modified : modified.toString() === document.uri.toString() ? original : undefined
      if (!peer) continue
      const scope = document.uri.scheme === "git-graph" ? document.uri : peer
      const git = gitResource(scope)
      resource = git?.exists ? git.uri : scope
      folder = vscode.workspace.getWorkspaceFolder(resource)
      if (folder) break
    }
  }
  const config = vscode.workspace.getConfiguration("commentTranslatePlus", resource)
  if (!config.get<boolean>("auto.enabled", false) || !folder) return false
  const include = config.get<string[]>("auto.include", ["**/*"])
  const exclude = config.get<string[]>("auto.exclude", [])
  const scopedDocument = { ...document, uri: resource }
  const matches = (pattern: string) => vscode.languages.match({ pattern: new vscode.RelativePattern(folder, pattern) }, scopedDocument) > 0
  return include.some(matches) && !exclude.some(matches)
}

export function gitResource(uri: vscode.Uri): { readonly uri: vscode.Uri; readonly exists: boolean } | undefined {
  if (uri.scheme !== "git" && uri.scheme !== "git-graph") return undefined
  try {
    const data: unknown = JSON.parse(uri.scheme === "git" ? uri.query : Buffer.from(uri.query, "base64").toString("utf8"))
    if (!data || typeof data !== "object") return undefined
    if (uri.scheme === "git") {
      const { path: filePath, ref } = data as Record<string, unknown>
      if (typeof filePath !== "string" || !path.isAbsolute(filePath) || typeof ref !== "string") return undefined
      return { uri: vscode.Uri.file(filePath), exists: true }
    }
    const { repo, filePath, exists } = data as Record<string, unknown>
    if (typeof repo !== "string" || !path.isAbsolute(repo) || typeof filePath !== "string" || !filePath || path.isAbsolute(filePath) || typeof exists !== "boolean") return undefined
    const absolute = path.resolve(repo, filePath)
    const relative = path.relative(repo, absolute)
    if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) return undefined
    return { uri: vscode.Uri.file(absolute), exists }
  } catch {
    return undefined
  }
}
