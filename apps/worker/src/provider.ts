import Anthropic from '@anthropic-ai/sdk'

export type ExtractionProvider = {
  model: string
  extract(prompt: string): Promise<{ rawResponse: string; toolInput: unknown }>
}

export class ProviderError extends Error {
  constructor(message: string, readonly rawResponse: string | null = null, options?: ErrorOptions) {
    super(message, options)
  }
}

const timeoutMs = 75_000
const toolName = 'record_document_fields'

export function createAnthropicProvider(apiKey: string | undefined, model: string | undefined): ExtractionProvider {
  const client = apiKey?.trim() ? new Anthropic({
    apiKey,
    timeout: timeoutMs,
    maxRetries: 2,
    middleware: [async (context, next) => {
      let response: Response
      try {
        response = await next(context)
      } catch (err) {
        // Transport errors fail the extraction. The SDK retries only transient HTTP statuses.
        throw new ProviderError('Anthropic connection failed', null, { cause: err })
      }
      if (response.ok || response.status === 429 || response.status >= 500) return response
      const headers = new Headers(response.headers)
      headers.set('x-should-retry', 'false')
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
    }],
  }) : null

  return {
    model: model?.trim() || '(unconfigured)',
    async extract(prompt) {
      if (!client) throw new ProviderError('ANTHROPIC_API_KEY is required for extraction')
      if (!model?.trim()) throw new ProviderError('ANTHROPIC_MODEL is required for extraction')

      const deadline = AbortSignal.timeout(timeoutMs)
      try {
        // The SDK's current types omit temperature, which the configured Haiku model accepts.
        const request = {
          model: model.trim(),
          max_tokens: 2500,
          temperature: 0,
          messages: [{ role: 'user', content: prompt }],
          tools: [{
            name: toolName,
            description: 'Report each requested field with a verbatim value and supporting quote, or a missing reason.',
            input_schema: {
              type: 'object',
              additionalProperties: false,
              required: ['fields'],
              properties: {
                fields: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['field', 'value', 'quote', 'reason'],
                    properties: {
                      field: { type: 'string' },
                      value: { type: ['string', 'null'] },
                      quote: { type: ['string', 'null'] },
                      reason: { type: ['string', 'null'] },
                    },
                  },
                },
              },
            },
          }],
          tool_choice: { type: 'tool', name: toolName, disable_parallel_tool_use: true },
        } satisfies Anthropic.MessageCreateParamsNonStreaming & { temperature: 0 }
        const response = await client.messages.create(request, { signal: deadline })
        const tool = response.content.find((item) => item.type === 'tool_use' && item.name === toolName)
        return { rawResponse: JSON.stringify(response), toolInput: tool?.type === 'tool_use' ? tool.input : undefined }
      } catch (err) {
        if (deadline.aborted || err instanceof Anthropic.APIConnectionTimeoutError) {
          throw new ProviderError('Anthropic extraction timed out after 75 seconds')
        }
        if (err instanceof Anthropic.APIError) {
          const status = err.status ? ` (HTTP ${err.status})` : ''
          throw new ProviderError(`Anthropic request failed${status}: ${err.message}`, JSON.stringify(err.error) ?? null)
        }
        throw err
      }
    },
  }
}
