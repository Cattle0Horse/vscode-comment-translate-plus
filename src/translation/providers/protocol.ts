import type { PreserveTerms } from "../../model/translation.ts"
import type { TextUnit } from "../../model/document.ts"
import type { ProviderTrace } from "../../model/events.ts"
import type { ModelFeedback } from "../../model/diagnostics.ts"

export interface ProviderSettings {
  readonly apiUrl: string
  readonly model: string
  readonly systemPrompt: string
  readonly userPrompt: string
  readonly languageNames: Readonly<Record<string, string>>
  readonly preserveTerms: PreserveTerms
  readonly apiKey: string
  readonly sourceLanguage: string
  readonly targetLanguage: string
}

export interface TranslationRequest {
  readonly settings: ProviderSettings
  readonly context: string
  readonly sensitiveValues?: readonly string[]
  readonly retryFeedback?: readonly (ModelFeedback & { readonly index: number })[]
  /** Exact prior response, or aligned prior items selected in the current source order. */
  readonly previousOutput?: string | readonly string[]
  readonly items: readonly (Pick<TextUnit, "id" | "text" | "format" | "kind"> & { readonly hasMarkers?: boolean })[]
}

export interface HttpResponse {
  readonly text: string
  readonly url: string
  readonly cookies: string
}

export interface ProviderContext {
  readonly signal: AbortSignal
  accept(item: { readonly id: string; readonly text: string }): void
  output(text: string): void
  trace(event: ProviderTrace): void
  request(url: string, init?: Omit<RequestInit, "signal">, itemId?: string): Promise<HttpResponse>
}

export interface TranslationProvider {
  readonly id: string
  readonly defaultApiUrl: string
  readonly adaptive?: boolean
  readonly supportsLanguageReview?: boolean
  readonly supportsRetryFeedback?: boolean
  readonly defaultPrompts?: { readonly system: string; readonly user: string }
  validate?(settings: ProviderSettings): void
  measure?(request: TranslationRequest): { readonly characters: number; readonly referenceCharacters: number }
  prepare(request: TranslationRequest): PreparedRequest | Promise<PreparedRequest>
}

/** The measured messages and the sent messages belong to the same compiled request. */
export interface PreparedRequest {
  readonly characters: number
  readonly referenceCharacters: number
  send(context: ProviderContext): Promise<void>
}
