import type { PreparedInput, TranslationValue, TranslationCandidate } from "../model/translation.ts"
import type { FailedTranslation } from "../model/events.ts"
import { ModelRetry, TranslationFailure, describeError, failureCode } from "../model/diagnostics.ts"
import { prepareTranslation } from "../documents/terms.ts"
import { validateTranslation } from "../documents/validation.ts"
import { finalizeTranslation } from "./results.ts"
import { isTargetLanguage, unlikelyTargetLanguage } from "../documents/languageDetection.ts"
import type { ServiceSettings } from "./settings.ts"
import type { TranslationProvider } from "./providers/protocol.ts"
import { protectSensitiveText, sensitiveValues } from "../documents/secrets.ts"

const englishLanguageNames = new Intl.DisplayNames(["en"], { type: "language" })

export class TranslationUnit {
  prepared?: ReturnType<typeof prepareTranslation>
  translation?: TranslationValue
  failure?: unknown
  feedback?: ModelRetry
  attempts = 0
  skipped = false
  private contextlessRecoveryAttempted = false
  private languageReviewed = false
  private candidate?: { readonly value: TranslationCandidate; readonly restored: boolean }

  constructor(
    readonly source: PreparedInput["units"][number],
    private readonly settings: ServiceSettings,
    private readonly provider: TranslationProvider,
    readonly interest?: AbortSignal
  ) {}

  get wanted(): boolean {
    return !this.interest?.aborted
  }

  get pending(): boolean {
    return this.wanted && this.translation === undefined
  }

  get canRetry(): boolean {
    return (
      this.pending &&
      (this.attempts < this.settings.maxTranslationAttempts ||
        (this.attempts >= this.settings.maxTranslationAttempts && this.feedback?.recovery === "without-context" && !this.contextlessRecoveryAttempted))
    )
  }

  async prepare(collisions: string): Promise<void> {
    if (this.source.preserved || (this.source.kind === "identifier" && this.source.sensitiveValues?.some((value) => this.source.text.includes(value)))) {
      const failure = validateTranslation(this.source, this.source.text)
      if (failure) throw failure
      this.translation = this.source.text
    } else if (this.settings.skipSameLanguage && isTargetLanguage(this.source, this.settings.targetLanguage, this.settings.preserveTerms)) {
      this.skipped = true
      this.translation = this.source.text
    } else {
      const prepared = prepareTranslation(this.source, this.settings.minimumMarkerCharacters, collisions)
      const secrets =
        this.source.sensitiveValues !== undefined && (prepared.text === this.source.text || prepared.text === this.source.content)
          ? this.source.sensitiveValues
          : await sensitiveValues([prepared.text], this.source.sensitiveValues ?? [this.settings.apiKey])
      const protectedText = protectSensitiveText(prepared.text, secrets, collisions)
      this.prepared = {
        ...prepared,
        text: protectedText.text,
        hasMarkers: prepared.hasMarkers || protectedText.hasSecrets,
        needsTranslation: prepared.needsTranslation && !/^\s*<REDACTED\d+_\d+>\s*$/u.test(protectedText.text),
        restore: (text, normalized) => prepared.restore(protectedText.restore(text), normalized)
      }
    }
  }

  beginAttempt(): void {
    if (!this.canRetry) throw Error("translation-attempts-exhausted")
    if (this.attempts >= this.settings.maxTranslationAttempts) this.contextlessRecoveryAttempted = true
    this.attempts++
  }

  reject(error: unknown): void {
    this.failure = error
    // Transport failures do not invalidate the last model correction.
    if (error instanceof ModelRetry) this.feedback = error
  }

  accept(text: string, canReview: (review: ModelRetry) => boolean, diagnosticCodes: readonly string[] = []): void {
    const leaked = diagnosticCodes.find((code) => text.includes(code) && !(this.source.content ?? this.source.text).includes(code))
    let restored: string | undefined
    let body: string | undefined
    try {
      restored = this.prepared!.restore(text, (normalized) => {
        body = normalized
      })
      const translation = finalizeTranslation(this.source, restored)
      if (leaked)
        throw new ModelRetry(
          {
            reason: "The response included a retry diagnostic identifier absent from the source.",
            instruction: `Exclude diagnostic text, including ${leaked}, and explanations from the translation.`
          },
          {
            code: "translation-feedback-leaked",
            difference: { reason: "模型将重试错误标识混入译文。", expected: "仅翻译当前原文，不翻译或引用重试诊断。", actual: leaked }
          }
        )
      this.reviewLanguage(text, translation === this.source.text, canReview)
      this.translation = translation
      this.failure = undefined
      this.feedback = undefined
      this.candidate = undefined
    } catch (error) {
      if (error instanceof ModelRetry && body !== undefined && !leaked) {
        const candidate = this.prepared!.candidate(body)
        if (candidate !== undefined && (!this.candidate || restored !== undefined || !this.candidate.restored))
          this.candidate = { value: { kind: "candidate", text: candidate, attempt: this.attempts, code: failureCode(error) }, restored: restored !== undefined }
      }
      throw error
    }
  }

  finishCandidate(): boolean {
    if (!this.pending || !this.candidate) return false
    this.translation = this.candidate.value
    this.candidate = undefined
    return true
  }

  private reviewLanguage(text: string, unchanged: boolean, canReview: (review: ModelRetry) => boolean): void {
    if (!this.provider.supportsLanguageReview || !this.prepared!.needsTranslation) return
    if (unchanged && (this.languageReviewed || this.attempts >= this.settings.maxTranslationAttempts)) return
    const evidence = unlikelyTargetLanguage(text, this.settings.targetLanguage)
    if (!evidence) return
    const languageName = (code: string): string => (Object.hasOwn(this.settings.languageNames, code) ? this.settings.languageNames[code] : englishLanguageNames.of(code)!)
    const targetLanguage = languageName(this.settings.targetLanguage.trim())
    const review = new ModelRetry(
      {
        reason: `The response may be in ${languageName(evidence.language)} instead of ${targetLanguage}.`,
        instruction: `Translate the source into ${targetLanguage}. Preserve wording only where translation is unnecessary.`
      },
      {
        code: unchanged ? "translation-language-review" : "translation-language-mismatch",
        advisory: true,
        difference: {
          reason: unchanged ? "译文语种与目标语种可能不一致；检测仅供参考，不能据此认定模型选择有误。" : "模型改写了正文，但译文仍有非目标语种证据；检测评分不是校准概率。",
          expected: this.settings.targetLanguage,
          actual: `${evidence.language}，匹配评分 ${evidence.score.toFixed(3)}，目标语种评分 ${evidence.targetScore.toFixed(3)}（非校准概率）`
        }
      }
    )
    if (unchanged && !canReview(review)) return
    this.languageReviewed = true
    throw review
  }

  diagnostic(error = this.failure, includeDifference = true): FailedTranslation {
    const code = failureCode(error)
    return {
      id: this.source.id,
      start: this.source.start,
      source: this.source.content ?? this.source.text,
      attempts: this.attempts,
      code,
      difference: includeDifference && error instanceof TranslationFailure && error.difference ? error.difference : { reason: describeError(code) }
    }
  }
}
