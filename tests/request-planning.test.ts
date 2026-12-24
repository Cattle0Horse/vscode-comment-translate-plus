import { emptyPreserveTerms } from "../src/documents/terms.ts"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { test } from "node:test"
import { TranslationService } from "../src/translation/engine.ts"
import { prepareInput } from "../src/translation/prepare.ts"
import { RequestGate } from "../src/translation/requestGate.ts"
import type { ServiceSettings } from "../src/translation/settings.ts"
import { chatFixture, listBatch, requestTranslation, limits } from "./support/fixtures.ts"

test("partial model failure adjusts learned capacity using the attempted batch, not just the failed remainder", async (t) => {
  const fixture = await chatFixture(t, (_body, items, call) => items.map((item, index) => (call === 1 && index === 1 ? "" : item)).join("\n%%\n"))
  const input = listBatch(4)
  const settings = { ...fixture.settings }
  await requestTranslation(fixture.service, settings, input, new AbortController().signal, fixture.gate)
  const next = fixture.seen.length
  await requestTranslation(fixture.service, settings, input, new AbortController().signal, fixture.gate)
  assert.equal(fixture.seen[next].items.length, 2, "A single failed item incorrectly collapsed the learned batch capacity to one.")
})

test("later batches exclude abandoned units while retaining the request item limit", async (t) => {
  let release!: () => void
  let began!: () => void
  const firstRequest = new Promise<void>((resolve) => {
    began = resolve
  })
  const requests: string[][] = []
  const server = createServer(async (request, response) => {
    const chunks: Uint8Array[] = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString()) as { messages: { role: string; content: string }[] }
    const items = body.messages.find((message) => message.role === "user")!.content.split("\n\n%%\n\n")
    requests.push(items)
    if (requests.length === 1)
      await new Promise<void>((resolve) => {
        release = resolve
        began()
      })
    response.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: items.join("\n\n%%\n\n") } }] }))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const gate = new RequestGate(100, 1)
  const controller = new AbortController()
  t.after(() => {
    controller.abort()
    release?.()
    gate.dispose()
    server.close()
    server.closeAllConnections()
  })
  const settings: ServiceSettings = {
    ...limits,
    minimumMarkerCharacters: 32,
    provider: "openai",
    apiUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    model: "mock",
    apiKey: "",
    systemPrompt: "",
    userPrompt: "${content}",
    languageNames: {},
    preserveTerms: emptyPreserveTerms,
    sourceLanguage: "auto",
    targetLanguage: "zh-CN",
    skipSameLanguage: false,
    maxItemsPerRequest: 2,
    maxRequestCharacters: 12000,
    maxContextCharacters: 0,
    includeContext: false,
    adaptiveBatching: false,
    batchBySemanticScope: false,
    initialItemsPerRequest: 2,
    initialRequestCharacters: 6000,
    batchGrowthSuccesses: 3,
    batchGrowthItems: 1,
    batchGrowthFactor: 1.25,
    batchShrinkFactor: 0.5,
    maxTranslationAttempts: 3
  }
  const units = Array.from({ length: 5 }, (_, index) => ({
    id: String(index),
    text: `Original paragraph number ${index}.`,
    start: index * 40,
    end: index * 40 + 28,
    format: "text" as const
  }))
  const interests = new Map(units.map((unit) => [unit.id, new AbortController()]))
  const pending = new TranslationService().request(
    settings,
    await prepareInput(settings, { units }),
    controller.signal,
    gate,
    undefined,
    undefined,
    new Map([...interests].map(([id, interest]) => [id, interest.signal]))
  )
  await firstRequest
  interests.get("3")!.abort("hover-target-changed")
  release()
  const result = await pending
  assert.ok(
    requests.every((items) => items.length <= settings.maxItemsPerRequest),
    "Replanning exceeded the HTTP item limit."
  )
  assert.ok(!requests.flat().includes(units[3].text), "An abandoned unit remained in the compiled HTTP payload.")
  assert.deepEqual(result.map((item) => item.id).sort(), ["0", "1", "2", "4"])
})

test("BatchPolicy binary search matches character budget, semantic scope, and oversized unit boundaries", async (t) => {
  const fixture = await chatFixture(t, (_body, items) => items.join("\n%%\n"))
  const { BatchPolicy } = await import("../src/translation/planning.ts")
  const { TranslationUnit } = await import("../src/translation/unit.ts")
  const { getProvider } = await import("../src/translation/providers/index.ts")
  const settings: ServiceSettings = {
    ...fixture.settings,
    systemPrompt: "",
    userPrompt: "${content}",
    includeContext: false,
    maxContextCharacters: 0,
    maxItemsPerRequest: 20,
    initialItemsPerRequest: 20,
    maxRequestCharacters: 400,
    initialRequestCharacters: 300,
    adaptiveBatching: true,
    batchBySemanticScope: true
  }
  const provider = getProvider(settings.provider)
  const makeUnits = async (count: number, length: number, scope = "s0") => {
    const units = Array.from({ length: count }, (_, index) => ({
      id: "u" + index,
      text: "Word ".repeat(Math.ceil(length / 5)).slice(0, length),
      start: index * (length + 1),
      end: index * (length + 1) + length,
      format: "text" as const,
      scope
    }))
    const prepared = await prepareInput(settings, { units })
    return Promise.all(
      prepared.units.map(async (source) => {
        const unit = new TranslationUnit(source, settings, provider)
        await unit.prepare("")
        return unit
      })
    )
  }
  const policy = new BatchPolicy(settings, provider)
  // Soft character target (300) caps batch before maxItems (20).
  const targetBatch = await policy.plan(await makeUnits(20, 40))
  assert.equal(targetBatch.kind, "ready")
  assert.equal(targetBatch.reason, "达到请求字符目标")
  assert.ok(targetBatch.compiled.request.characters <= 300)
  // Verify adding one more unit exceeds the soft character target.
  const all = await makeUnits(20, 40)
  const next = await policy.compile(all.slice(0, targetBatch.units.length + 1))
  assert.ok(next.request.characters > 300)
  // Semantic scope change caps the batch before budget.
  const mixed = [...(await makeUnits(2, 20, "a")), ...(await makeUnits(2, 20, "b"))]
  const scoped = await policy.plan(mixed)
  assert.equal(scoped.kind, "ready")
  assert.equal(scoped.units.length, 2)
  assert.equal(scoped.reason, "语义范围变化")
  // Single unit exceeding hard budget returns oversized.
  const oversized = await policy.plan(await makeUnits(1, 500))
  assert.equal(oversized.kind, "oversized")
  // Single unit between soft target (300) and hard max (400) is still admitted as ready.
  const between = await policy.plan(await makeUnits(2, 350))
  assert.equal(between.kind, "ready")
  assert.equal(between.units.length, 1)
  assert.equal(between.reason, "达到请求字符上限")
})
