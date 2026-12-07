import Anthropic from '@anthropic-ai/sdk'
import { responseJsonSchema } from '@lomi/core'
import { maxRetries, ProviderError, schemaName, timeoutMs } from './shared.js'
import type { ProviderAdapter } from './shared.js'

/** Force the extraction tool and return its structured input for shared validation. */
export const extractWithAnthropic: ProviderAdapter = async ({
  apiKey, model, temperature, maxOutputTokens, prompt, fetch, signal,
}) => {
  const client = new Anthropic({ apiKey, fetch, timeout: timeoutMs, maxRetries, logLevel: 'off' })
  const request = {
    model,
    max_tokens: maxOutputTokens,
    ...(temperature === null ? {} : { temperature }),
    messages: [{ role: 'user', content: prompt }],
    tools: [{
      name: schemaName,
      description: 'Report the requested fields and their evidence.',
      input_schema: { ...responseJsonSchema, type: 'object' },
    }],
    // Forced tool use is incompatible with Anthropic extended thinking.
    tool_choice: { type: 'tool', name: schemaName, disable_parallel_tool_use: true },
  } satisfies Anthropic.MessageCreateParamsNonStreaming & { temperature?: number }

  const response = await client.messages.create(request, { signal })
  if (response.stop_reason === 'max_tokens') throw new ProviderError('Anthropic output was truncated (max_tokens)')
  if (response.stop_reason === 'refusal') throw new ProviderError('Anthropic refused the extraction')
  const tool = response.content?.find((block) => block.type === 'tool_use' && block.name === schemaName)
  if (tool?.type !== 'tool_use') throw new ProviderError('Anthropic returned no extraction tool output')
  return { kind: 'object', value: tool.input }
}
