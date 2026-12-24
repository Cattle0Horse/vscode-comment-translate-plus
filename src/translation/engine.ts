import { BatchPolicy } from "./planning.ts"
import type { CompiledBatch } from "./planning.ts"
import { TranslationUnit } from "./unit.ts"
import type { PreparedInput, TranslationItem } from "../model/translation.ts"
import type { RequestGate } from "./requestGate.ts"
import { CacheCapacityFailure, ModelRetry, RequestRetry, TranslationFailure, cancellationReason, failureCode } from "../model/diagnostics.ts"
import { requestScope, retryDelay } from "./transport.ts"
import { request } from "./http.ts"
import { getProvider } from "./providers/index.ts"
import type { TranslationProvider } from "./providers/protocol.ts"
import type { ProviderTrace, TranslationDetail, TranslationTrace } from "../model/events.ts"
import type { ServiceSettings } from "./settings.ts"
import { requestPolicyIdentity, validateService } from "./settings.ts"

export interface TranslationRequestOptions {
  readonly completed?: (item: TranslationItem) => void
  readonly trace?: TranslationTrace
  readonly interests?: ReadonlyMap<string, AbortSignal>
  readonly priority?: (id: string) => number
  readonly admit?: (ids: readonly string[]) => void
}

export class TranslationService {
  private readonly policies = new Map<string, BatchPolicy>()
  private sequence = 0

  clear(): void {
    this.policies.clear()
  }

  async request(settings: ServiceSettings, batch: PreparedInput, signal: AbortSignal, gate: RequestGate, options: TranslationRequestOptions = {}): Promise<readonly TranslationItem[]> {
    settings = { ...settings, sourceLanguage: settings.sourceLanguage.trim() || "auto", targetLanguage: settings.targetLanguage.trim() }
    validateService(settings)
    signal.throwIfAborted()
    gate.configureScope(requestScope(settings), settings)
    const provider = getProvider(settings.provider)
    const key = requestPolicyIdentity(settings)
    const policy = settings.adaptiveBatching ? (this.policies.get(key) ?? new BatchPolicy(settings, provider)) : new BatchPolicy(settings, provider)
    if (settings.adaptiveBatching) {
      this.policies.delete(key)
      this.policies.set(key, policy)
      while (this.policies.size > 16) this.policies.delete(this.policies.keys().next().value!)
    }
    return new TranslationRun({
      settings,
      provider,
      batch,
      signal,
      gate,
      policy,
      taskId: "T" + ++this.sequence,
      ...options
    }).execute()
  }
}

interface TranslationRunConfig extends TranslationRequestOptions {
  readonly settings: ServiceSettings
  readonly provider: TranslationProvider
  readonly batch: PreparedInput
  readonly signal: AbortSignal
  readonly gate: RequestGate
  readonly policy: BatchPolicy
  readonly taskId: string
}

interface PreviousResponse {
  readonly units: readonly TranslationUnit[]
  readonly text: string
  readonly items: ReadonlyMap<TranslationUnit, string>
}

interface AttemptOutcome {
  readonly lastOutput: string | undefined
  readonly outputItems: Map<TranslationUnit, string>
  readonly reasons: Map<string, unknown>
  readonly modelRequest: Extract<ProviderTrace, { kind: "model-request" }>["payload"] | undefined
  readonly modelResponse: string | undefined
  readonly sent: number
  readonly reason: unknown
}

function retryDeadline(units: readonly TranslationUnit[]): number {
  let deadline = 0
  for (const unit of units) {
    if (unit.failure instanceof RequestRetry) deadline = Math.max(deadline, unit.failure.retryAt ?? 0)
  }
  return deadline
}

function resolvePreviousOutput(units: readonly TranslationUnit[], previous?: PreviousResponse): string | readonly string[] | undefined {
  const contextlessRecovery = units.some((unit) => unit.feedback?.recovery === "without-context" && unit.attempts > 1)
  if (contextlessRecovery || !previous) return undefined
  if (units.length === previous.units.length && units.every((unit, index) => unit === previous.units[index])) return previous.text
  if (units.every((unit) => previous.items.has(unit))) return units.map((unit) => previous.items.get(unit)!)
  return undefined
}

class TranslationRun {
  private readonly settings: ServiceSettings
  private readonly provider: TranslationProvider
  private readonly units: readonly TranslationUnit[]
  private readonly signal: AbortSignal
  private readonly gate: RequestGate
  private readonly policy: BatchPolicy
  private readonly taskId: string
  private readonly completed?: (item: TranslationItem) => void
  private readonly trace?: TranslationTrace
  private readonly priority: (id: string) => number
  private readonly admit?: (ids: readonly string[]) => void
  private readonly controller = new AbortController()
  private readonly combined: AbortSignal
  private readonly started = performance.now()
  private requestSequence = 0
  private httpRequests = 0

  constructor(config: TranslationRunConfig) {
    this.settings = config.settings
    this.provider = config.provider
    this.signal = config.signal
    this.gate = config.gate
    this.policy = config.policy
    this.taskId = config.taskId
    this.completed = config.completed
    this.trace = config.trace
    this.priority = config.priority ?? (() => 2)
    this.admit = config.admit
    this.units = config.batch.units.map((unit) => new TranslationUnit(unit, this.settings, this.provider, config.interests?.get(unit.id)))
    this.combined = AbortSignal.any([this.signal, this.controller.signal])
  }

  private emit(event: TranslationDetail): void {
    this.trace?.emit({ ...event, taskId: this.taskId })
  }

  private finish(error?: unknown): void {
    const remaining = this.units.filter((unit) => unit.pending)
    const accepted = this.units.filter((unit) => unit.translation !== undefined)
    const skipped = accepted.filter((unit) => unit.skipped).length
    const changed = accepted.filter((unit) => unit.translation !== unit.source.text).length
    let status: Extract<TranslationDetail, { kind: "finish" }>["status"] = "complete"
    if (this.signal.aborted || this.units.some((unit) => !unit.wanted)) status = "cancelled"
    else if (remaining.length) status = accepted.length ? "partial" : "failed"
    else if (error !== undefined) status = "failed"
    this.emit({
      kind: "finish",
      status,
      total: this.units.length,
      completed: accepted.length,
      skipped,
      changed,
      unchanged: accepted.length - skipped - changed,
      httpRequests: this.httpRequests,
      elapsedMs: Math.round(performance.now() - this.started),
      failures: remaining.map((unit) => unit.diagnostic(unit.failure ?? error)),
      candidates: accepted.flatMap((unit) => (typeof unit.translation === "string" ? [] : [{ id: unit.source.id, attempt: unit.translation!.attempt, code: unit.translation!.code }])),
      cancellationReasons:
        status === "cancelled"
          ? [
              ...new Set(
                this.signal.aborted ? [cancellationReason(this.signal.reason)] : this.units.filter((unit) => !unit.wanted).map((unit) => cancellationReason(unit.interest?.reason))
              )
            ]
          : undefined,
      code: status === "cancelled" || error === undefined ? undefined : failureCode(error)
    })
  }

  private publish(unit: TranslationUnit, text: string, diagnosticCodes: readonly string[] = []): void {
    this.combined.throwIfAborted()
    if (!unit.pending) return
    unit.accept(text, (review) => this.policy.canReview(unit, review, text), diagnosticCodes)
    this.deliver(unit)
  }

  private deliver(unit: TranslationUnit): void {
    try {
      this.completed?.({ id: unit.source.id, text: unit.translation! })
    } catch (error) {
      unit.translation = undefined
      unit.reject(error)
      throw error
    }
  }

  private async prepare(): Promise<void> {
    let collisions = [
      ...new Set(this.units.flatMap(({ source }) => [source.text, ...source.reference.map((block) => block.text)]).flatMap((text) => text.match(/<CTP(?:\d+_)?|<REDACTED\d+_/g) ?? []))
    ].join("\n")
    collisions += "\n" + [this.settings.systemPrompt, this.settings.userPrompt].flatMap((text) => text.match(/<REDACTED\d+_/gu) ?? []).join("\n")
    let started = performance.now()
    for (const unit of this.units) {
      if (performance.now() - started >= 8) {
        await new Promise((resolve) => setTimeout(resolve, 0))
        started = performance.now()
      }
      this.combined.throwIfAborted()
      if (!unit.wanted) continue
      await unit.prepare(collisions)
      this.combined.throwIfAborted()
      const redacted = unit.prepared?.text.match(/<REDACTED\d+_/gu)
      if (redacted?.length) collisions += "\n" + redacted.join("\n")
      if (unit.translation !== undefined) this.deliver(unit)
      else if (!unit.prepared!.needsTranslation) this.publish(unit, unit.prepared!.text)
    }
  }

  private watchAbandon(units: readonly TranslationUnit[]): { readonly abandoned: AbortController; readonly detach: () => void } {
    const abandoned = new AbortController()
    const signals = units.flatMap((unit) => (unit.interest ? [unit.interest] : []))
    const cancelUnused = (): void => {
      if (units.every((unit) => !unit.wanted)) abandoned.abort(signals.find((signal) => signal.aborted)?.reason)
    }
    for (const interest of signals) interest.addEventListener("abort", cancelUnused, { once: true })
    cancelUnused()
    return {
      abandoned,
      detach: () => {
        for (const interest of signals) interest.removeEventListener("abort", cancelUnused)
      }
    }
  }

  private diagnosticCodes(units: readonly TranslationUnit[], batch: CompiledBatch): readonly string[] {
    if (!this.provider.supportsRetryFeedback) return []
    return [
      ...new Set([
        ...units.flatMap((unit) => (unit.feedback ? [failureCode(unit.feedback)] : [])),
        ...(batch.payload.retryFeedback?.flatMap((feedback) => (feedback.reason + "\n" + feedback.instruction).match(/\b(?:translation|service)-[a-z][a-z0-9-]+\b/g) ?? []) ?? [])
      ])
    ]
  }

  private async sendAttempt(
    units: readonly TranslationUnit[],
    batch: CompiledBatch,
    requestSignal: AbortSignal,
    attempt: number,
    notBefore: number,
    detach: () => void
  ): Promise<AttemptOutcome> {
    const targets = new Map(units.map((unit) => [unit.source.id, unit]))
    const reasons = new Map<string, unknown>()
    const diagnosticCodes = this.diagnosticCodes(units, batch)
    let modelRequest: Extract<ProviderTrace, { kind: "model-request" }>["payload"] | undefined
    let modelResponse: string | undefined
    let lastOutput: string | undefined
    const outputItems = new Map<TranslationUnit, string>()
    let sent = 0
    let reason: unknown
    try {
      await batch.request.send({
        signal: requestSignal,
        output: (text) => {
          lastOutput = text
        },
        trace: (event) => {
          if (!this.trace?.details) return
          if (event.kind === "model-request") modelRequest = event.payload
          else modelResponse = event.payload
        },
        accept: (item) => {
          if (!item || typeof item.id !== "string" || typeof item.text !== "string")
            throw new ModelRetry(
              { reason: "The response item was missing or invalid.", instruction: "Provide a non-empty translation for this item." },
              { code: "translation-item-invalid" }
            )
          const unit = targets.get(item.id)
          if (!unit || outputItems.has(unit))
            throw new ModelRetry(
              { reason: "The response contained an unknown or duplicate item.", instruction: "Return exactly one translation per source item, in the original order." },
              { code: "translation-items-mismatch" }
            )
          outputItems.set(unit, item.text)
          try {
            this.publish(unit, item.text, diagnosticCodes)
          } catch (error) {
            reasons.set(item.id, error)
          }
        },
        request: (url, init = {}, itemId) => {
          const priority = (): number => {
            if (itemId !== undefined) return this.priority(itemId)
            let highest = Infinity
            for (const unit of units) if (unit.wanted) highest = Math.min(highest, this.priority(unit.source.id))
            return highest === Infinity ? 2 : highest
          }
          return request(this.gate, url, init, requestSignal, this.settings, {
            attempt,
            notBefore,
            started: () => {
              sent++
              this.httpRequests++
            },
            priority
          })
        }
      })
      requestSignal.throwIfAborted()
      if (outputItems.size !== units.length)
        throw new ModelRetry(
          { reason: "The response item count does not match the source items.", instruction: "Return exactly one translation per source item, in the original order." },
          {
            code: "translation-items-mismatch",
            difference: { reason: "返回条目数量不匹配。", expected: units.length + " 项", actual: outputItems.size + " 项" }
          }
        )
      reason = reasons.values().next().value
    } catch (error) {
      reason = error instanceof SyntaxError ? Error("service-response-invalid") : error
    } finally {
      detach()
    }
    return { lastOutput, outputItems, reasons, modelRequest, modelResponse, sent, reason }
  }

  private recordRequest(
    requestId: string,
    units: readonly TranslationUnit[],
    failed: readonly TranslationUnit[],
    batch: CompiledBatch,
    batchReason: string,
    attempt: number,
    started: number,
    requestSignal: AbortSignal,
    outcome: AttemptOutcome,
    nextBatchSize?: number
  ): void {
    this.emit({
      kind: "request",
      requestId,
      ids: units.map((unit) => unit.source.id),
      attempt,
      elapsedMs: Math.round(performance.now() - started),
      httpRequests: outcome.sent,
      cancelled: requestSignal.aborted,
      cancellationReason: requestSignal.aborted ? cancellationReason(requestSignal.reason) : undefined,
      detailsIncluded: !!this.trace?.details,
      completed: units.filter((unit) => unit.translation !== undefined).length,
      failures: failed.map((unit) => unit.diagnostic(unit.failure, outcome.reasons.has(unit.source.id) || !outcome.reasons.size)),
      nextBatchSize,
      retryDelayMs: nextBatchSize ? Math.max(0, Math.ceil(retryDeadline(failed) - performance.now())) : undefined,
      sourceCharacters: batch.payload.items.reduce((sum, item) => sum + item.text.length, 0),
      contextCharacters: batch.request.referenceCharacters,
      inputCharacters: batch.request.characters,
      referenceKinds: batch.request.referenceCharacters ? [...new Set(units.flatMap((unit) => unit.source.reference.map((block) => block.kind)))] : [],
      batchReason,
      modelRequest: outcome.modelRequest,
      modelResponse: outcome.modelResponse
    })
  }

  private async run(candidates: readonly TranslationUnit[], batchReason = "重新组批待恢复项", compiled?: CompiledBatch, previous?: PreviousResponse): Promise<void> {
    this.combined.throwIfAborted()
    const units = candidates.filter((unit) => unit.pending)
    if (!units.length) return
    const batch = compiled && units.length === candidates.length ? compiled : await this.policy.compile(units, undefined, resolvePreviousOutput(units, previous))
    if (!this.policy.fits(batch)) {
      if (units.length > 1) {
        const middle = Math.ceil(units.length / 2)
        await this.run(units.slice(0, middle), "重试消息超出预算，继续拆批", undefined, previous)
        await this.run(units.slice(middle), "重试消息超出预算，继续拆批", undefined, previous)
      } else units[0].reject(this.policy.oversized(batch.request.characters))
      return
    }
    this.admit?.(units.map((unit) => unit.source.id))
    const { abandoned, detach } = this.watchAbandon(units)
    const requestSignal = AbortSignal.any([this.combined, abandoned.signal])
    const notBefore = retryDeadline(units)
    for (const unit of units) unit.beginAttempt()
    const attempt = Math.max(...units.map((unit) => unit.attempts))
    const requestId = this.taskId + "/R" + ++this.requestSequence
    const started = performance.now()
    const outcome = await this.sendAttempt(units, batch, requestSignal, attempt, notBefore, detach)
    const failed = units.filter((unit) => unit.pending)
    if (outcome.reason instanceof RequestRetry && outcome.reason.retryAt === undefined && !requestSignal.aborted)
      outcome.reason.retryAt = performance.now() + retryDelay(this.settings, attempt)
    for (const unit of failed) unit.reject(outcome.reasons.get(unit.source.id) ?? outcome.reason)
    const record = (nextBatchSize?: number) => this.recordRequest(requestId, units, failed, batch, batchReason, attempt, started, requestSignal, outcome, nextBatchSize)
    const capacityFailure = [...outcome.reasons.values(), outcome.reason].find((error) => error instanceof CacheCapacityFailure)
    if (capacityFailure) {
      record()
      throw capacityFailure
    }
    if (this.combined.aborted) {
      record()
      this.combined.throwIfAborted()
    }
    if (abandoned.signal.aborted) {
      record()
      return
    }
    if (!failed.length) {
      record()
      this.policy.succeeded(units.length, batchReason)
      return
    }
    let recovery: ReturnType<BatchPolicy["recover"]>
    try {
      recovery = this.policy.recover(failed, units.length)
    } catch (error) {
      record()
      throw error
    }
    record(recovery?.size)
    if (recovery) {
      let response: PreviousResponse | undefined
      if (!failed.some((unit) => failureCode(unit.failure) === "translation-feedback-leaked"))
        response = outcome.lastOutput === undefined ? previous : { units, text: outcome.lastOutput, items: outcome.outputItems }
      for (let index = 0; index < recovery.units.length; index += recovery.size) {
        const next = recovery.units.slice(index, index + recovery.size)
        await this.run(next, undefined, undefined, response)
      }
    }
  }

  async execute(): Promise<readonly TranslationItem[]> {
    const active = new Set<Promise<void>>()
    let failure: { error: unknown } | undefined
    this.emit({ kind: "start", total: this.units.length })
    try {
      await this.prepare()
      const remaining = new Set(this.units.filter((unit) => unit.pending))
      const priority = (): number => {
        let highest = Infinity
        for (const unit of remaining) if (unit.pending) highest = Math.min(highest, this.priority(unit.source.id))
        return highest === Infinity ? 2 : highest
      }
      while (remaining.size) {
        if (failure) throw failure.error
        this.combined.throwIfAborted()
        // Choose units only when the shared HTTP budget has room. A new
        // viewport can then overtake the unplanned tail of a whole document.
        await this.gate.plan(
          async () => {
            if (failure) return
            let highest = Infinity
            let candidates: TranslationUnit[] = []
            for (const unit of remaining) {
              if (!unit.pending) continue
              const current = this.priority(unit.source.id)
              if (current < highest) {
                highest = current
                candidates = []
              }
              if (current === highest) candidates.push(unit)
            }
            if (!candidates.length) {
              remaining.clear()
              return
            }
            const batch = await this.policy.plan(candidates)
            if (batch.kind === "oversized") {
              batch.unit.reject(this.policy.oversized(batch.characters))
              remaining.delete(batch.unit)
              return
            }
            for (const unit of batch.units) remaining.delete(unit)
            const work = this.run(batch.units, batch.reason, batch.compiled)
              .catch((error) => {
                failure ??= { error }
                if (!(error instanceof CacheCapacityFailure)) this.controller.abort("request-failed")
              })
              .finally(() => active.delete(work))
            active.add(work)
          },
          this.combined,
          priority,
          requestScope(this.settings)
        )
      }
      await Promise.all(active)
      if (failure) throw failure.error
      this.combined.throwIfAborted()
      for (const unit of this.units) if (unit.pending && !unit.canRetry && unit.finishCandidate()) this.deliver(unit)
      const unresolved = this.units.find((unit) => unit.pending && unit.failure !== undefined)
      if (unresolved) throw unresolved.failure
      this.finish()
      return this.units.filter((unit) => unit.translation !== undefined).map((unit) => ({ id: unit.source.id, text: unit.translation! }))
    } catch (error) {
      if (!(error instanceof CacheCapacityFailure)) this.controller.abort("request-failed")
      await Promise.allSettled(active)
      let finalError = error
      if (!this.signal.aborted && !(error instanceof CacheCapacityFailure)) {
        try {
          for (const unit of this.units) if (unit.finishCandidate()) this.deliver(unit)
          if (this.units.every((unit) => !unit.pending)) {
            this.finish()
            return this.units.filter((unit) => unit.translation !== undefined).map((unit) => ({ id: unit.source.id, text: unit.translation! }))
          }
        } catch (deliveryError) {
          finalError = deliveryError
        }
      }
      this.finish(finalError)
      throw this.signal.aborted ? finalError : new TranslationFailure(failureCode(finalError), !!this.trace)
    }
  }
}
