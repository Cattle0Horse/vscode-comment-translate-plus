import type { ProviderSettings, TranslationProvider } from "./protocol.ts"
import { modelRequest, splitTranslations, defaultSystemPrompt, defaultUserPrompt } from "./prompts.ts"
import { ModelRetry, RequestRetry } from "../../model/diagnostics.ts"
import { redactSensitiveText, sensitiveValues } from "../../documents/secrets.ts"

interface CachedPromptSecrets {
  readonly apiKey: string
  readonly systemPrompt: string
  readonly userPrompt: string
  readonly promise: Promise<readonly string[]>
}

const promptSecretsCache = new WeakMap<ProviderSettings, CachedPromptSecrets>()

function getPromptSecrets(settings: ProviderSettings): Promise<readonly string[]> {
  const cached = promptSecretsCache.get(settings)
  if (cached && cached.apiKey === settings.apiKey && cached.systemPrompt === settings.systemPrompt && cached.userPrompt === settings.userPrompt) return cached.promise
  const entry: CachedPromptSecrets = {
    apiKey: settings.apiKey,
    systemPrompt: settings.systemPrompt,
    userPrompt: settings.userPrompt,
    promise: sensitiveValues([settings.systemPrompt, settings.userPrompt], [settings.apiKey]).catch((error) => {
      if (promptSecretsCache.get(settings) === entry) promptSecretsCache.delete(settings)
      throw error
    })
  }
  promptSecretsCache.set(settings, entry)
  return entry.promise
}

export const openai: TranslationProvider = {
  id: "openai",
  defaultApiUrl: "",
  adaptive: true,
  supportsLanguageReview: true,
  supportsRetryFeedback: true,
  defaultPrompts: { system: defaultSystemPrompt, user: defaultUserPrompt },
  validate(settings) {
    if (!settings.model.trim()) throw Error("service-settings-incomplete")
  },
  measure(request) {
    const { payload, referenceCharacters } = modelRequest(request)
    return {
      characters: payload.messages.reduce((sum, message) => sum + message.content.length, 0),
      referenceCharacters
    }
  },
  async prepare(request) {
    const { settings, items } = request
    const { separator, payload, referenceCharacters } = modelRequest(request)
    let secrets: readonly string[]
    if (request.sensitiveValues !== undefined) {
      const extraTexts: string[] = []
      if (request.previousOutput !== undefined) {
        if (typeof request.previousOutput === "string") extraTexts.push(request.previousOutput)
        else extraTexts.push(...request.previousOutput)
      }
      if (request.retryFeedback?.length) {
        for (const feedback of request.retryFeedback) extraTexts.push(feedback.reason, feedback.instruction)
      }
      const [promptSecrets, extraSecrets] = await Promise.all([getPromptSecrets(settings), extraTexts.length ? sensitiveValues(extraTexts, [settings.apiKey]) : Promise.resolve([])])
      secrets = [...new Set([...request.sensitiveValues, ...promptSecrets, ...extraSecrets])].filter(Boolean).sort((a, b) => b.length - a.length)
    } else {
      secrets = await sensitiveValues(
        payload.messages.map((message) => message.content),
        [settings.apiKey]
      )
    }
    for (const message of payload.messages) message.content = redactSensitiveText(message.content, secrets)
    return {
      characters: payload.messages.reduce((sum, message) => sum + message.content.length, 0),
      referenceCharacters,
      async send(context) {
        context.trace({ kind: "model-request", payload })
        const response = await context.request(settings.apiUrl, {
          method: "POST",
          redirect: "error",
          headers: { "Content-Type": "application/json", ...(settings.apiKey ? { Authorization: "Bearer " + settings.apiKey } : {}) },
          body: JSON.stringify(payload)
        })
        context.trace({ kind: "model-response", payload: response.text })
        let body: { choices?: { finish_reason?: string; message?: { content?: unknown } }[] }
        try {
          body = JSON.parse(response.text)
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error
          throw new RequestRetry("service-response-invalid", false, { reason: "接口响应不是有效的 JSON 信封。" })
        }
        const choice = body?.choices?.[0]
        if (typeof choice?.finish_reason !== "string")
          throw new RequestRetry("service-response-incomplete", false, { reason: "接口响应缺少生成结束状态。", expected: "finish_reason", actual: "缺失" })
        if (typeof choice.message?.content === "string") context.output(choice.message.content)
        if (choice?.finish_reason !== "stop")
          throw new ModelRetry(
            { reason: `Generation ended with finish_reason=${choice.finish_reason}, expected stop.`, instruction: "Provide a complete translation for every source item." },
            {
              code: "service-response-incomplete",
              difference: {
                reason: "模型没有正常结束生成。",
                expected: "finish_reason=stop",
                actual: "finish_reason=" + (choice?.finish_reason ?? "（缺失）")
              }
            }
          )
        if (typeof choice.message?.content !== "string")
          throw new RequestRetry("service-response-incomplete", false, {
            reason: "接口没有返回文本译文。",
            expected: "message.content 为字符串",
            actual: typeof choice.message?.content
          })
        const content = choice.message.content
        // Reject copied request controls before positional splitting can turn their
        // source-text tails into apparently successful unchanged translations.
        const controls = [
          ...payload.messages.filter((message) => message.role !== "assistant").map((message) => message.content.trim()),
          ...(request.retryFeedback?.flatMap((feedback) => [feedback.reason, feedback.instruction]) ?? [])
        ].map((control) => control.replace(/\r\n/gu, "\n"))
        const source = items
          .map((item) => item.text)
          .join("\n\n" + separator + "\n\n")
          .replace(/\r\n/gu, "\n")
        const responseText = content.replace(/\r\n/gu, "\n")
        if (controls.some((control) => control && responseText.includes(control) && !source.includes(control)))
          throw new ModelRetry(
            {
              reason: "The response copied request instructions or retry feedback absent from the source items.",
              instruction: "Return only the translation of each source item. Exclude request instructions, retry feedback, context and explanations."
            },
            {
              code: "translation-feedback-leaked",
              difference: { reason: "模型回显了请求指令或重试诊断，整批条目归属不可靠。", expected: "仅返回各项译文，不包含请求指令或重试诊断。" }
            }
          )
        for (const [index, text] of splitTranslations(content, separator, items.length).entries()) context.accept({ id: items[index].id, text })
      }
    }
  }
}
