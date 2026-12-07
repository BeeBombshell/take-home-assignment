import OpenAI from 'openai'
import { responseJsonSchema } from '@lomi/core'
import { maxRetries, ProviderError, schemaName, timeoutMs } from './shared.js'
import type { ProviderAdapter } from './shared.js'

/** Request strict schema output and return the first completion's JSON text for validation. */
export const extractWithOpenAI: ProviderAdapter = async ({
  apiKey, model, temperature, maxOutputTokens, prompt, fetch, signal,
}) => {
  const client = new OpenAI({ apiKey, fetch, timeout: timeoutMs, maxRetries, logLevel: 'off' })
  const supportsLowEffort = /^(?:o[134](?:-|$)|gpt-5(?:[.-]|$))/u.test(model) && !/-(?:chat|pro)(?:-|$)/u.test(model)
  const response = await client.chat.completions.create({
    model,
    max_completion_tokens: maxOutputTokens,
    ...(temperature === null ? {} : { temperature }),
    ...(supportsLowEffort ? { reasoning_effort: 'low' } : {}),
    messages: [{ role: 'user', content: prompt }],
    response_format: {
      type: 'json_schema',
      json_schema: { name: schemaName, strict: true, schema: responseJsonSchema },
    },
  }, { signal })
  const choice = response.choices?.[0]
  if (choice?.finish_reason === 'length') throw new ProviderError('OpenAI output was truncated (length)')
  if (choice?.finish_reason === 'content_filter') throw new ProviderError('OpenAI blocked the extraction (content_filter)')
  if (choice?.message?.refusal) throw new ProviderError('OpenAI refused the extraction')
  const text = choice?.message?.content
  if (!text?.trim()) throw new ProviderError('OpenAI returned no extraction output')
  return { kind: 'json', text }
}
