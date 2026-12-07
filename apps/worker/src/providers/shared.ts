import type { ProviderOutput } from '@lomi/core'

export const timeoutMs = 75_000
export const maxRetries = 2
export const schemaName = 'record_document_fields'
export const retryableStatuses = [429, ...Array.from({ length: 100 }, (_, index) => 500 + index)]

export type ProviderSettings = {
  apiKey: string
  model: string
  temperature: number | null
  maxOutputTokens: number
}

export type ProviderRequest = ProviderSettings & {
  prompt: string
  fetch: typeof globalThis.fetch
  signal: AbortSignal
}

export type ProviderAdapter = (request: ProviderRequest) => Promise<ProviderOutput>

export class ProviderError extends Error {
  constructor(message: string, readonly rawResponse: string | null = null) {
    super(message)
  }
}

/** Remove both literal and JSON-escaped forms of the credential from diagnostics. */
export function redactSecret(message: string, secret: string) {
  return message.replaceAll(secret, '[redacted]').replaceAll(JSON.stringify(secret).slice(1, -1), '[redacted]')
}

/** Check the raw HTTP body when the SDK fails without returning parsed output. */
function isMalformedJson(body: string) {
  try {
    JSON.parse(body)
    return false
  } catch {
    return true
  }
}

/** Bound the full provider call, capture a redacted HTTP response, and normalize errors across SDKs. */
export async function callProvider(
  adapter: ProviderAdapter,
  settings: ProviderSettings,
  prompt: string,
  transport: typeof globalThis.fetch,
) {
  const deadline = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let rawResponse: string | null = null
  let status: number | undefined
  let exchangeFailed = false
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      deadline.abort()
      reject(new Error('LLM extraction timed out after 75 seconds'))
    }, timeoutMs)
  })
  // Keep the SDK's own abort signal and the shared deadline active on every request.
  const fetch: typeof globalThis.fetch = async (input, init) => {
    deadline.signal.throwIfAborted()
    if (exchangeFailed) throw new Error('LLM connection failed')
    const signal = init?.signal ? AbortSignal.any([init.signal, deadline.signal]) : deadline.signal
    let response: Response
    status = undefined
    try {
      response = await transport(input, { ...init, signal })
      status = response.status
      const body = await response.clone().text()
      // PostgreSQL text cannot store literal NUL bytes from a malformed response.
      rawResponse = redactSecret(body, settings.apiKey).replaceAll('\0', '\\u0000')
    } catch (err) {
      exchangeFailed = true
      throw err
    }

    // OpenAI and Anthropic otherwise also retry HTTP 408 and 409.
    if (!response.ok && !retryableStatuses.includes(response.status)) {
      const headers = new Headers(response.headers)
      headers.set('x-should-retry', 'false')
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
    }
    return response
  }

  try {
    const output = await Promise.race([adapter({ ...settings, prompt, fetch, signal: deadline.signal }), timeout])
    return { output, rawResponse }
  } catch (err) {
    let message = 'LLM request failed'
    if (deadline.signal.aborted) message = 'LLM extraction timed out after 75 seconds'
    else if (status === 401 || status === 403) message = `LLM authentication failed (HTTP ${status})`
    else if (status === 429) message = 'LLM rate limit exceeded (HTTP 429)'
    else if (err instanceof ProviderError) message = err.message
    else if (status && status >= 400) message = `LLM request failed (HTTP ${status})`
    else if (exchangeFailed) message = 'LLM connection failed'
    else if (rawResponse !== null && isMalformedJson(rawResponse)) message = 'LLM returned a malformed JSON response body'
    throw new ProviderError(message, rawResponse)
  } finally {
    clearTimeout(timer)
  }
}
