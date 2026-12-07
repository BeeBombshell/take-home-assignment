import type { ProviderOutput } from '@lomi/core'
import { extractWithAnthropic } from './providers/anthropic.js'
import { extractWithGemini } from './providers/gemini.js'
import { extractWithOpenAI } from './providers/openai.js'
import { callProvider, ProviderError, redactSecret } from './providers/shared.js'
import type { ProviderAdapter, ProviderSettings } from './providers/shared.js'

export { ProviderError }

export type ProviderMetadata = { provider: string; model: string; temperature: number | null }

export type ExtractionProvider = ProviderMetadata & {
  extract(prompt: string): Promise<{ output: ProviderOutput; rawResponse: string | null }>
}

export const providerKeyNames = {
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  gemini: 'GEMINI_API_KEY',
} as const

/** Remove any configured provider credential before logging configuration text. */
export function redactProviderKeys(message: string, env: NodeJS.ProcessEnv) {
  for (const keyName of Object.values(providerKeyNames)) {
    const key = env[keyName]?.trim()
    if (key) message = redactSecret(message, key)
  }
  return message
}

const adapters: Record<keyof typeof providerKeyNames, ProviderAdapter> = {
  anthropic: extractWithAnthropic,
  openai: extractWithOpenAI,
  gemini: extractWithGemini,
}

/** Accept only provider names explicitly registered in the key map. */
function isProvider(value: string): value is keyof typeof providerKeyNames {
  return Object.hasOwn(providerKeyNames, value)
}

/** Validate settings while retaining provider metadata for successful and failed runs. */
export function readProviderConfiguration(env: NodeJS.ProcessEnv):
  | { metadata: ProviderMetadata; error: string }
  | { metadata: ProviderMetadata; settings: ProviderSettings; adapter: ProviderAdapter } {
  const provider = env.LLM_PROVIDER?.trim()
  const model = env.LLM_MODEL?.trim()
  const configuredTemperature = env.LLM_TEMPERATURE?.trim() || '0'
  const temperature = configuredTemperature === 'omit' ? null : Number(configuredTemperature)
  const validTemperature = temperature === null || (Number.isFinite(temperature) && temperature >= 0 && temperature <= 2)
  const maxOutputTokens = Number(env.LLM_MAX_OUTPUT_TOKENS?.trim() || '8192')
  const metadata = {
    provider: provider && isProvider(provider) ? provider : provider ? '(invalid)' : '(unconfigured)',
    model: model || '(unconfigured)',
    temperature: validTemperature ? temperature : null,
  }

  if (!provider) return { metadata, error: 'LLM_PROVIDER is required for extraction' }
  if (!isProvider(provider)) return { metadata, error: 'Unknown LLM_PROVIDER. Use anthropic, openai, or gemini.' }
  if (!model) return { metadata, error: 'LLM_MODEL is required for extraction' }

  const keyName = providerKeyNames[provider]
  const apiKey = env[keyName]?.trim()
  if (!apiKey) return { metadata, error: `${keyName} is required for extraction` }
  if (!validTemperature) {
    return { metadata, error: 'LLM_TEMPERATURE must be a number from 0 to 2 or omit' }
  }
  if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1) {
    return { metadata, error: 'LLM_MAX_OUTPUT_TOKENS must be a positive integer' }
  }

  return { metadata, settings: { apiKey, model, temperature, maxOutputTokens }, adapter: adapters[provider] }
}

/** Defer configuration errors until extraction so the worker can record a visible failed run. */
export function createExtractionProvider(
  configuration: ReturnType<typeof readProviderConfiguration>,
  fetch: typeof globalThis.fetch = globalThis.fetch,
): ExtractionProvider {
  return {
    ...configuration.metadata,
    async extract(prompt) {
      if ('error' in configuration) throw new ProviderError(configuration.error)
      return callProvider(configuration.adapter, configuration.settings, prompt, fetch)
    },
  }
}
