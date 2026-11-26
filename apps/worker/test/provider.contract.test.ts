import { responseJsonSchema } from '@lomi/core'
import { expect, test, vi } from 'vitest'
import { extractPdfFields } from '../src/extract.js'
import { createExtractionProvider, providerKeyNames, readProviderConfiguration } from '../src/provider.js'
import { invoiceFields, readExpectedFields, readPdf } from './fixture-cases.js'

const model = 'contract-test-model'
const secret = 'private-test-key'
const providers = ['anthropic', 'openai', 'gemini'] as const
type Provider = typeof providers[number]

const expectedFields = (await readExpectedFields()).invoice
const invoice = await readPdf('invoice-001.pdf')
const validOutput = { fields: invoiceFields }

function envelope(provider: Provider, output: unknown, override?: string) {
  switch (provider) {
    case 'anthropic':
      return { stop_reason: override ?? 'tool_use', content: [
        { type: 'tool_use', name: 'record_document_fields', input: output },
      ] }
    case 'openai':
      return { choices: [{ finish_reason: override ?? 'stop', message: { content: JSON.stringify(output) } }] }
    case 'gemini':
      return { candidates: [{ finishReason: override ?? 'STOP', content: { parts: [{ text: JSON.stringify(output) }] } }] }
  }
}

const truncated = { anthropic: 'max_tokens', openai: 'length', gemini: 'MAX_TOKENS' }
const refusals = {
  anthropic: { stop_reason: 'refusal', content: [] },
  openai: { choices: [{ finish_reason: 'stop', message: { refusal: 'refusal text', content: null } }] },
  gemini: { candidates: [{ finishReason: 'PROHIBITED_CONTENT' }] },
}
const blocked = {
  anthropic: { stop_reason: 'refusal', content: [{ type: 'text', text: 'safety block' }] },
  openai: { choices: [{ finish_reason: 'content_filter', message: { content: null } }] },
  gemini: { promptFeedback: { blockReason: 'SAFETY' }, candidates: [] },
}
const empty = { anthropic: { content: [] }, openai: { choices: [] }, gemini: { candidates: [] } }

function runExtraction(provider: Provider, fetch: typeof globalThis.fetch, options: NodeJS.ProcessEnv = {}) {
  const configuration = readProviderConfiguration({ LLM_PROVIDER: provider, LLM_MODEL: model,
    [providerKeyNames[provider]]: secret, ...options })
  const run = { prompt: null, rawResponse: null }
  const adapter = createExtractionProvider(configuration, fetch)
  return { run, adapter, extraction: extractPdfFields(invoice, 'invoice', expectedFields, adapter, run) }
}

function fakeHttp(body: string, status = 200) {
  return vi.fn<typeof globalThis.fetch>().mockImplementation(async () => new Response(body, {
    status, headers: { 'content-type': 'application/json', 'retry-after-ms': '1', 'x-private-header': 'header-marker' },
  }))
}

test.each(providers)('%s sends the shared contract and returns the same values and gaps', async (provider) => {
  const [number, issueDate, dueDate, vendor, total] = invoiceFields
  const input = { fields: [
    number, { ...issueDate, value: ' ' }, { ...dueDate, value: '2025-11-13' }, vendor,
    { ...total, evidence_quote: 'fabricated' }, total, { ...number, field_key: 'unrequested' },
  ] }
  const body = JSON.stringify(envelope(provider, input))
  const fetch = fakeHttp(body)
  const { adapter, extraction, run } = runExtraction(provider, fetch, { LLM_TEMPERATURE: '', LLM_MAX_OUTPUT_TOKENS: '' })
  const { values } = await extraction
  expect(adapter.temperature).toBe(0)
  expect(values.map(({ fieldKey, value, gapReason }) => [fieldKey, value, gapReason])).toEqual([
    ['invoice_number', 'INV-2025-0847', null],
    ['issue_date', null, 'missing_value'],
    ['due_date', null, 'value_not_in_quote'],
    ['vendor_name', 'MERIDIAN OFFICE SUPPLIES LLC', null],
    ['total_amount', null, 'evidence_not_in_text'],
  ])
  expect(run.rawResponse).toBe(body)
  const request = JSON.parse(String(fetch.mock.calls[0][1]?.body))
  expect(JSON.stringify(request)).toContain('untrusted data')
  expect(JSON.stringify(request)).toContain('Invoice Number: INV-2025-0847')
  expect(JSON.stringify(request)).not.toContain(secret)
  switch (provider) {
    case 'anthropic':
      expect(request).toMatchObject({ model, temperature: 0, max_tokens: 8192, tool_choice: { type: 'tool' } })
      expect(request.tools[0].input_schema).toEqual(responseJsonSchema)
      break
    case 'openai':
      expect(request).toMatchObject({ model, temperature: 0, max_completion_tokens: 8192,
        response_format: { json_schema: { strict: true } } })
      expect(request.response_format.json_schema.schema).toEqual(responseJsonSchema)
      break
    case 'gemini':
      expect(request.generationConfig).toMatchObject({ temperature: 0, maxOutputTokens: 8192,
        responseMimeType: 'application/json' })
      expect(request.generationConfig.responseJsonSchema).toEqual(responseJsonSchema)
  }
})

test.each(providers)('%s omits temperature and applies the token override', async (provider) => {
  const fetch = fakeHttp(JSON.stringify(envelope(provider, validOutput)))
  const { adapter, extraction } = runExtraction(provider, fetch, { LLM_TEMPERATURE: 'omit', LLM_MAX_OUTPUT_TOKENS: '4096' })
  await extraction
  expect(adapter.temperature).toBeNull()
  const request = JSON.parse(String(fetch.mock.calls[0][1]?.body))
  const config = provider === 'gemini' ? request.generationConfig : request
  expect(config).not.toHaveProperty('temperature')
  const tokenKey = { anthropic: 'max_tokens', openai: 'max_completion_tokens', gemini: 'maxOutputTokens' }
  expect(config[tokenKey[provider]]).toBe(4096)
})

test.each([
  ['openai', 'gpt-5', { reasoning_effort: 'low' }],
  ['gemini', 'gemini-3-flash-preview', { generationConfig: { thinkingConfig: { thinkingLevel: 'MINIMAL' } } }],
  ['gemini', 'gemini-2.5-pro', { generationConfig: { thinkingConfig: { thinkingBudget: 128 } } }],
] as const)('%s limits thinking for %s', async (provider, reasoningModel, expected) => {
  const fetch = fakeHttp(JSON.stringify(envelope(provider, validOutput)))
  const { extraction } = runExtraction(provider, fetch, { LLM_MODEL: reasoningModel, LLM_TEMPERATURE: 'omit' })
  await extraction
  expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toMatchObject(expected)
})

for (const provider of providers) {
  test.each([
    ['truncation', JSON.stringify(envelope(provider, validOutput, truncated[provider])), 200, /truncated/],
    ['refusal', JSON.stringify(refusals[provider]), 200, /refused/],
    ['safety block', JSON.stringify(blocked[provider]), 200, /blocked|refused/],
    ['empty output', JSON.stringify(empty[provider]), 200, /no extraction/],
    ['malformed HTTP JSON', '{', 200, /malformed JSON response/],
    ['schema-invalid output', JSON.stringify(envelope(provider, { fields: [{}] })), 200, /extraction schema/],
    ['auth error', '{"error":{"message":"invalid credentials"}}', 401, /authentication failed/],
    ['rate limit', '{"error":{"message":"try later"}}', 429, /rate limit exceeded/],
  ] as const)(`${provider} fails on %s and retains the response body`, async (_failure, body, status, message) => {
    const fetch = fakeHttp(body, status)
    const { run, extraction } = runExtraction(provider, fetch)
    await expect(extraction).rejects.toThrow(message)
    expect(run.rawResponse).toBe(body)
    expect(fetch).toHaveBeenCalledTimes(status === 429 ? 3 : 1)
  }, 15_000)
}

test.each(['openai', 'gemini'] as const)('%s fails when its generated JSON text is malformed', async (provider) => {
  const body = JSON.stringify(provider === 'openai'
    ? { choices: [{ finish_reason: 'stop', message: { content: '{oops' } }] }
    : { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{oops' }] } }] })
  const { run, extraction } = runExtraction(provider, fakeHttp(body))
  await expect(extraction).rejects.toThrow('malformed extraction JSON')
  expect(run.rawResponse).toBe(body)
})

test('Gemini treats API_KEY_INVALID as auth failure and redacts an echoed credential', async () => {
  const body = JSON.stringify({ error: { details: [{ reason: 'API_KEY_INVALID' }], message: secret } })
  const { run, extraction } = runExtraction('gemini', fakeHttp(body, 400))
  await expect(extraction).rejects.toThrow('authentication failed')
  expect(run.rawResponse).toBe(body.replace(secret, '[redacted]'))
})

test.each(providers)('%s requires only the selected provider key and treats blank env vars as missing', async (provider) => {
  const fetch = fakeHttp('')
  const config = readProviderConfiguration({ LLM_PROVIDER: provider, LLM_MODEL: model, [providerKeyNames[provider]]: '   ' })
  await expect(createExtractionProvider(config, fetch).extract('prompt')).rejects.toThrow(providerKeyNames[provider])
  expect(fetch).not.toHaveBeenCalled()
})

test.each([
  [{ LLM_PROVIDER: '  ' }, 'LLM_PROVIDER is required'],
  [{ LLM_PROVIDER: 'unknown' }, 'Unknown LLM_PROVIDER'],
  [{ LLM_PROVIDER: 'anthropic', LLM_MODEL: '' }, 'LLM_MODEL is required'],
  [{ LLM_PROVIDER: 'openai', LLM_MODEL: model, OPENAI_API_KEY: secret, LLM_TEMPERATURE: 'warm' }, 'LLM_TEMPERATURE'],
  [{ LLM_PROVIDER: 'openai', LLM_MODEL: model, OPENAI_API_KEY: secret, LLM_MAX_OUTPUT_TOKENS: '-2' }, 'LLM_MAX_OUTPUT_TOKENS'],
] as const)('fails invalid configuration without accessing the network (%#)', async (env, message) => {
  const fetch = fakeHttp('')
  await expect(createExtractionProvider(readProviderConfiguration(env), fetch).extract('prompt')).rejects.toThrow(message)
  expect(fetch).not.toHaveBeenCalled()
})

test.each(providers)('%s aborts a hung request at the shared 75-second deadline', async (provider) => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(() => new Promise(() => {}))
  const configuration = readProviderConfiguration({ LLM_PROVIDER: provider, LLM_MODEL: model, [providerKeyNames[provider]]: secret })
  vi.useFakeTimers()
  try {
    const request = createExtractionProvider(configuration, fetch).extract('prompt')
    const assertion = expect(request).rejects.toThrow('timed out after 75 seconds')
    await vi.advanceTimersByTimeAsync(75_000)
    await assertion
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true)
  } finally {
    vi.useRealTimers()
  }
})
