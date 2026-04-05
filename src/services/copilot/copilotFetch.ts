/**
 * Custom `fetch` for the Anthropic SDK that transparently routes
 * requests through the GitHub Copilot API.
 *
 * When the Anthropic SDK calls fetch('/v1/messages', …), this wrapper:
 *  1. Parses the Anthropic request body
 *  2. Converts it to OpenAI /chat/completions format
 *  3. Sends it to api.githubcopilot.com with proper Copilot headers
 *  4. Converts the response (streaming or not) back to Anthropic format
 *  5. Returns a Response that the Anthropic SDK can decode normally
 */

import { logForDebugging } from '../../utils/debug.js'
import {
  clearCopilotTokenCache,
  getCopilotApiEndpoint,
  getCopilotBearerToken,
  rotateCopilotAccount,
} from './copilotAuth.js'
import {
  anthropicToOpenAIRequest,
  createAnthropicSSEStream,
  openAIToAnthropicResponse,
} from './copilotTranslate.js'

const MAX_RETRIES_ON_401 = 2
const MAX_RETRIES_ON_429 = 3

/**
 * Creates a fetch function that proxies Anthropic SDK requests
 * through the GitHub Copilot chat completions API.
 */
export function createCopilotFetch(): (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response> {
  return async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input)

    // Only intercept Anthropic messages endpoint
    if (!url.includes('/messages')) {
      // Pass-through for non-messages requests (models list, etc.)
      return fetch(input, init)
    }

    // Parse the Anthropic request body
    let anthropicBody: Record<string, unknown>
    try {
      const bodyStr =
        typeof init?.body === 'string'
          ? init.body
          : init?.body
            ? new TextDecoder().decode(
                init.body as BufferSource,
              )
            : '{}'
      anthropicBody = JSON.parse(bodyStr)
    } catch {
      return fetch(input, init)
    }

    const isStreaming = anthropicBody.stream !== false
    const model = (anthropicBody.model as string) || 'claude-sonnet-4-20250514'

    logForDebugging(
      `[Copilot] Intercepting ${isStreaming ? 'streaming' : 'non-streaming'} request for model=${model}`,
    )

    // Convert to OpenAI format
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const openAIBody = anthropicToOpenAIRequest(anthropicBody as any)

    // Attempt with retry on 401/429
    for (let attempt = 0; attempt <= MAX_RETRIES_ON_401 + MAX_RETRIES_ON_429; attempt++) {
      const bearerToken = await getCopilotBearerToken()
      const endpoint = getCopilotApiEndpoint()
      const completionsUrl = `${endpoint}/chat/completions`

      logForDebugging(
        `[Copilot] POST ${completionsUrl} (attempt ${attempt + 1})`,
      )

      const resp = await fetch(completionsUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${bearerToken}`,
          'Content-Type': 'application/json',
          'Editor-Version': 'vscode/1.100.0',
          'Editor-Plugin-Version': 'copilot-chat/0.28.0',
          'Copilot-Integration-Id': 'vscode-chat',
          'Openai-Intent': 'conversation-panel',
          'User-Agent': 'ClaudeCodeHaha/1.0',
          Accept: isStreaming ? 'text/event-stream' : 'application/json',
        },
        body: JSON.stringify(openAIBody),
      })

      // Retry on 401 (token expired)
      if (resp.status === 401 && attempt < MAX_RETRIES_ON_401) {
        logForDebugging(
          '[Copilot] Got 401, clearing cache and retrying…',
        )
        clearCopilotTokenCache()
        continue
      }

      // Rotate account on 429 (rate limited)
      if (resp.status === 429) {
        const retryAfterHeader = resp.headers.get('retry-after')
        const retryAfterMs = retryAfterHeader
          ? parseInt(retryAfterHeader, 10) * 1000
          : 60_000
        logForDebugging(
          `[Copilot] Got 429, rotating account (retry-after=${retryAfterMs}ms)…`,
        )
        const rotated = await rotateCopilotAccount(retryAfterMs)
        if (rotated && attempt < MAX_RETRIES_ON_429) {
          continue
        }
        // All accounts exhausted — fall through to error response
      }

      if (!resp.ok) {
        // Forward the error as an Anthropic-shaped error response
        const errBody = await resp.text().catch(() => '')
        logForDebugging(
          `[Copilot] Error ${resp.status}: ${errBody.slice(0, 200)}`,
        )
        return new Response(
          JSON.stringify({
            type: 'error',
            error: {
              type: 'api_error',
              message: `Copilot API error ${resp.status}: ${errBody.slice(0, 500)}`,
            },
          }),
          {
            status: resp.status,
            headers: { 'Content-Type': 'application/json' },
          },
        )
      }

      // ── Non-streaming response ──
      if (!isStreaming) {
        const oaiResponse = await resp.json()
        const anthropicResponse = openAIToAnthropicResponse(
          oaiResponse as Parameters<typeof openAIToAnthropicResponse>[0],
          model,
        )
        return new Response(JSON.stringify(anthropicResponse), {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'x-request-id': `copilot-${Date.now()}`,
          },
        })
      }

      // ── Streaming response ──
      if (!resp.body) {
        return new Response('No response body', { status: 500 })
      }

      const anthropicStream = createAnthropicSSEStream(resp.body, model)

      return new Response(anthropicStream, {
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          'x-request-id': `copilot-${Date.now()}`,
        },
      })
    }

    // Should never reach here, but just in case
    return new Response('Max retries exceeded', { status: 500 })
  }
}

/**
 * Check if Copilot provider is enabled via env var.
 */
export function isCopilotEnabled(): boolean {
  const v = process.env.CLAUDE_CODE_USE_COPILOT
  return v === '1' || v === 'true' || v === 'yes'
}
