import { ApiError, GoogleGenAI, ThinkingLevel } from '@google/genai'
import type { ThinkingConfig } from '@google/genai'
import { responseJsonSchema } from '@lomi/core'
import { maxRetries, ProviderError, retryableStatuses, timeoutMs } from './shared.js'
import type { ProviderAdapter } from './shared.js'

/** Set a low thinking level or budget for the Gemini model families that use these options. */
function thinkingConfig(model: string): ThinkingConfig | undefined {
  if (/^(?:models\/)?gemini-3/u.test(model)) {
    return { thinkingLevel: model.includes('flash') ? ThinkingLevel.MINIMAL : ThinkingLevel.LOW }
  }
  if (/^(?:models\/)?gemini-2\.5/u.test(model)) {
    return { thinkingBudget: model.includes('pro') ? 128 : 0 }
  }
}

/** Request schema-shaped JSON and collect the first candidate's non-thought text. */
export const extractWithGemini: ProviderAdapter = async ({
  apiKey, model, temperature, maxOutputTokens, prompt, fetch, signal,
}) => {
  const client = new GoogleGenAI({
    apiKey,
    vertexai: false,
    httpOptions: { fetch, timeout: timeoutMs, retryOptions: { attempts: maxRetries + 1, httpStatusCodes: retryableStatuses } },
  })
  const response = await client.models.generateContent({
    model,
    contents: prompt,
    config: {
      abortSignal: signal,
      maxOutputTokens,
      ...(temperature === null ? {} : { temperature }),
      thinkingConfig: thinkingConfig(model),
      responseMimeType: 'application/json',
      responseJsonSchema,
    },
  }).catch((err: unknown) => {
    if (err instanceof ApiError && err.status === 400 && err.message.includes('API_KEY_INVALID')) {
      throw new ProviderError('LLM authentication failed (HTTP 400, API_KEY_INVALID)')
    }
    throw err
  })
  if (response.promptFeedback?.blockReason && response.promptFeedback.blockReason !== 'BLOCKED_REASON_UNSPECIFIED') {
    throw new ProviderError('Gemini blocked the extraction prompt')
  }
  const candidate = response.candidates?.[0]
  if (candidate?.finishReason === 'MAX_TOKENS') throw new ProviderError('Gemini output was truncated (MAX_TOKENS)')
  if (candidate?.finishReason && !['STOP', 'FINISH_REASON_UNSPECIFIED'].includes(candidate.finishReason)) {
    throw new ProviderError('Gemini blocked or refused the extraction')
  }
  const text = candidate?.content?.parts?.filter((part) => !part.thought).map((part) => part.text ?? '').join('')
  if (!text?.trim()) throw new ProviderError('Gemini returned no extraction candidates with text')
  return { kind: 'json', text }
}
