import { ModelRetry, RequestRetry, TranslationFailure } from "../model/diagnostics.ts"
import { referenceText } from "../documents/references.ts"
import type { ServiceSettings } from "./settings.ts"
import type { TranslationRequest, PreparedRequest, TranslationProvider } from "./providers/protocol.ts"
import type { TranslationUnit } from "./unit.ts"
import { redactSensitiveText } from "../documents/secrets.ts"
import { modelRequest } from "./providers/prompts.ts"

export interface CompiledBatch {
  readonly payload: TranslationRequest
  readonly request: PreparedRequest
}

type PlannedBatch =
  | { readonly kind: "ready"; readonly units: readonly TranslationUnit[]; readonly reason: string; readonly compiled: CompiledBatch }
  | { readonly kind: "oversized"; readonly unit: TranslationUnit; readonly characters: number }

/** Owns the current provider's batch limits, learning, and recovery decisions. */
export class BatchPolicy {
  private readonly capacity?: { items: number; characters: number; successes: number }

  constructor(
    private readonly settings: ServiceSettings,
    private readonly provider: TranslationProvider
  ) {
    if (provider.adaptive)
      this.capacity = {
        items: Math.min(settings.initialItemsPerRequest, settings.maxItemsPerRequest),
        characters: Math.min(settings.initialRequestCharacters, settings.maxRequestCharacters),
        successes: 0
      }
  }

  private payload(units: readonly TranslationUnit[], review?: ModelRetry, previousOutput?: string | readonly string[]): TranslationRequest {
    const feedback = review ?? units.find((unit) => unit.feedback)?.feedback
    const recovery = feedback?.recovery === "without-context" && units.some((unit) => unit.attempts > 1) ? "without-context" : "default"
    const sensitiveValues = [this.settings.apiKey, ...units.flatMap((unit) => unit.source.sensitiveValues ?? [])]
    const redact = (text: string): string => redactSensitiveText(text, sensitiveValues)
    const payload: TranslationRequest = {
      settings: this.settings,
      sensitiveValues,
      previousOutput: recovery === "without-context" ? undefined : typeof previousOutput === "string" ? redact(previousOutput) : previousOutput?.map(redact),
      context:
        recovery === "without-context" || !this.settings.includeContext ? "" : redact(referenceText(units.map((unit) => ({ source: unit.source, hasMarkers: unit.prepared!.hasMarkers })))),
      retryFeedback: units.flatMap((unit, index) => {
        const feedback = (review ?? unit.feedback)?.feedback
        return feedback ? [{ index, reason: redact(feedback.reason), instruction: redact(feedback.instruction) }] : []
      }),
      items: units.map((unit) => {
        const prepared = unit.prepared!
        return { id: unit.source.id, format: unit.source.format, kind: unit.source.kind, text: prepared.text, hasMarkers: prepared.hasMarkers }
      })
    }
    return payload
  }

  async compile(units: readonly TranslationUnit[], review?: ModelRetry, previousOutput?: string | readonly string[]): Promise<CompiledBatch> {
    const payload = this.payload(units, review, previousOutput)
    return { payload, request: await this.provider.prepare(payload) }
  }

  canReview(unit: TranslationUnit, review: ModelRetry, previousOutput: string): boolean {
    const { payload, referenceCharacters } = modelRequest(this.payload([unit], review, previousOutput))
    return payload.messages.reduce((sum, message) => sum + message.content.length, 0) <= this.settings.maxRequestCharacters && referenceCharacters <= this.settings.maxContextCharacters
  }

  fits(batch: CompiledBatch): boolean {
    return batch.request.characters <= this.settings.maxRequestCharacters && batch.request.referenceCharacters <= this.settings.maxContextCharacters
  }

  oversized(characters: number): TranslationFailure {
    return new TranslationFailure("service-request-too-large", false, {
      reason: "完整单元、提示词与重试指引超出请求预算，未截断发送。",
      expected: String(this.settings.maxRequestCharacters),
      actual: String(characters)
    })
  }

  async plan(candidates: readonly TranslationUnit[]): Promise<PlannedBatch> {
    if (!candidates.length) throw Error("translation-items-mismatch")
    const maximum = Math.min(this.settings.maxItemsPerRequest, this.capacity?.items ?? this.settings.maxItemsPerRequest)
    let limit = Math.min(candidates.length, maximum)
    let scopeCapped = false
    if (this.settings.batchBySemanticScope) {
      const scope = candidates[0].source.scope
      for (let index = 1; index < limit; index++) {
        if (candidates[index].source.scope !== scope) {
          limit = index
          scopeCapped = true
          break
        }
      }
    }
    const withinBudget = (size: number, batch: CompiledBatch): boolean => this.fits(batch) && (size === 1 || !this.capacity || batch.request.characters <= this.capacity.characters)
    const failureReason = (batch: CompiledBatch): string =>
      !this.fits(batch) ? (batch.request.referenceCharacters > this.settings.maxContextCharacters ? "达到参考预算" : "达到请求字符上限") : "达到请求字符目标"

    const full = await this.compile(candidates.slice(0, limit))
    if (withinBudget(limit, full)) {
      const reason = scopeCapped ? "语义范围变化" : limit === maximum && candidates.length > maximum ? "达到项数目标" : "待译项已选完"
      return { kind: "ready", units: candidates.slice(0, limit), reason, compiled: full }
    }
    if (limit === 1) return { kind: "oversized", unit: candidates[0], characters: full.request.characters }

    let low = 0
    let high = limit
    let best: CompiledBatch | undefined
    let overflow: CompiledBatch = full
    while (low + 1 < high) {
      const middle = (low + high) >>> 1
      const candidate = await this.compile(candidates.slice(0, middle))
      if (withinBudget(middle, candidate)) {
        low = middle
        best = candidate
      } else {
        high = middle
        overflow = candidate
      }
    }
    if (low === 0) {
      const first = high === 1 ? overflow : await this.compile(candidates.slice(0, 1))
      if (!this.fits(first)) return { kind: "oversized", unit: candidates[0], characters: first.request.characters }
      best = first
      low = 1
    }
    return { kind: "ready", units: candidates.slice(0, low), reason: failureReason(overflow), compiled: best! }
  }

  succeeded(count: number, reason: string): void {
    const capacity = this.capacity
    if (!capacity || !this.settings.adaptiveBatching || (count < Math.min(capacity.items, this.settings.maxItemsPerRequest) && reason !== "达到请求字符目标")) return
    if (++capacity.successes < this.settings.batchGrowthSuccesses) return
    capacity.items = Math.min(this.settings.maxItemsPerRequest, capacity.items + this.settings.batchGrowthItems)
    capacity.characters = Math.min(this.settings.maxRequestCharacters, Math.ceil(capacity.characters * this.settings.batchGrowthFactor))
    capacity.successes = 0
  }

  recover(failed: readonly TranslationUnit[], attemptedCount: number): { readonly units: readonly TranslationUnit[]; readonly size: number } | undefined {
    const terminal = failed.find((unit) => !(unit.failure instanceof ModelRetry) && !(unit.failure instanceof RequestRetry))
    const modelRetry = failed.some((unit) => unit.failure instanceof ModelRetry)
    const contextless = failed.some((unit) => unit.feedback?.recovery === "without-context" && unit.attempts > 1)
    if (terminal || (!this.capacity && modelRetry && !contextless)) throw terminal?.failure ?? failed[0].failure
    if (attemptedCount > 1 && this.capacity && this.settings.adaptiveBatching && failed.some((unit) => unit.failure instanceof ModelRetry && !unit.failure.advisory)) {
      this.capacity.items = Math.max(1, Math.floor(Math.min(this.capacity.items, attemptedCount) * this.settings.batchShrinkFactor))
      this.capacity.characters = Math.max(256, Math.floor(this.capacity.characters * this.settings.batchShrinkFactor))
      this.capacity.successes = 0
    }
    const units = failed.filter((unit) => unit.canRetry)
    if (!units.length) return
    let size = units.length
    if (contextless) size = 1
    else if (modelRetry && this.capacity)
      size = units.some((unit) => unit.attempts >= this.settings.maxTranslationAttempts - 1)
        ? 1
        : Math.max(1, Math.min(this.capacity.items, Math.ceil(units.length * this.settings.batchShrinkFactor)))
    return { units, size }
  }
}
