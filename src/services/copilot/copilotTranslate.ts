/**
 * Anthropic ↔ OpenAI format translation.
 *
 * The Anthropic SDK produces /v1/messages requests.
 * The Copilot API speaks OpenAI /chat/completions.
 *
 * This module converts request bodies and streaming responses between the
 * two wire formats so the Anthropic SDK can transparently talk to Copilot.
 */

// ════════════════════════════════════════════════════════════════
// REQUEST TRANSLATION  (Anthropic → OpenAI)
// ════════════════════════════════════════════════════════════════

interface AnthropicContentBlock {
  type: string
  text?: string
  id?: string
  name?: string
  input?: unknown
  tool_use_id?: string
  content?: AnthropicContentBlock[] | string
  source?: unknown
  // catch-all for additional fields like cache_control etc.
  [key: string]: unknown
}

interface AnthropicMessage {
  role: 'user' | 'assistant'
  content: string | AnthropicContentBlock[]
}

interface AnthropicRequestBody {
  model: string
  max_tokens: number
  system?: string | AnthropicContentBlock[]
  messages: AnthropicMessage[]
  tools?: AnthropicTool[]
  tool_choice?: unknown
  stream?: boolean
  temperature?: number
  top_p?: number
  top_k?: number
  stop_sequences?: string[]
  metadata?: unknown
  // beta / extended-thinking fields
  thinking?: unknown
  [key: string]: unknown
}

interface AnthropicTool {
  name: string
  description?: string
  input_schema: unknown
}

// OpenAI message types
interface OpenAIMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content?: string | null
  name?: string
  tool_calls?: OpenAIToolCall[]
  tool_call_id?: string
}

interface OpenAIToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

interface OpenAITool {
  type: 'function'
  function: {
    name: string
    description?: string
    parameters: unknown
  }
}

interface OpenAIRequestBody {
  model: string
  max_tokens: number
  messages: OpenAIMessage[]
  tools?: OpenAITool[]
  tool_choice?: string | { type: string; function?: { name: string } }
  stream: boolean
  temperature?: number
  top_p?: number
  stop?: string[]
  [key: string]: unknown
}

// ── Request body conversion ────────────────────────────────────

/** Convert Anthropic /v1/messages body → OpenAI /chat/completions body */
export function anthropicToOpenAIRequest(
  body: AnthropicRequestBody,
): OpenAIRequestBody {
  const messages: OpenAIMessage[] = []

  // 1. System prompt → system message
  if (body.system) {
    const systemText =
      typeof body.system === 'string'
        ? body.system
        : body.system
            .filter((b) => b.type === 'text')
            .map((b) => b.text ?? '')
            .join('\n')
    if (systemText) {
      messages.push({ role: 'system', content: systemText })
    }
  }

  // 2. Convert messages
  for (const msg of body.messages) {
    if (msg.role === 'user') {
      pushUserMessage(messages, msg)
    } else if (msg.role === 'assistant') {
      pushAssistantMessage(messages, msg)
    }
  }

  // 3. Convert tools
  const tools: OpenAITool[] | undefined = body.tools?.map((t) => ({
    type: 'function' as const,
    function: {
      name: t.name,
      description: t.description,
      parameters: t.input_schema,
    },
  }))

  // 4. Convert tool_choice
  let toolChoice: OpenAIRequestBody['tool_choice']
  if (body.tool_choice) {
    const tc = body.tool_choice as { type?: string; name?: string }
    if (tc.type === 'auto') toolChoice = 'auto'
    else if (tc.type === 'any') toolChoice = 'required'
    else if (tc.type === 'tool' && tc.name)
      toolChoice = { type: 'function', function: { name: tc.name } }
    else toolChoice = 'auto'
  }

  const result: OpenAIRequestBody = {
    model: body.model,
    max_tokens: body.max_tokens,
    messages,
    stream: body.stream !== false, // default to streaming
  }

  if (tools?.length) result.tools = tools
  if (toolChoice) result.tool_choice = toolChoice
  if (body.temperature !== undefined) result.temperature = body.temperature
  if (body.top_p !== undefined) result.top_p = body.top_p
  if (body.stop_sequences?.length) result.stop = body.stop_sequences

  return result
}

// ── Message helpers ────────────────────────────────────────────

function pushUserMessage(
  out: OpenAIMessage[],
  msg: AnthropicMessage,
): void {
  if (typeof msg.content === 'string') {
    out.push({ role: 'user', content: msg.content })
    return
  }

  // Content may contain tool_result blocks mixed with text
  const textParts: string[] = []
  for (const block of msg.content) {
    if (block.type === 'text') {
      textParts.push(block.text ?? '')
    } else if (block.type === 'tool_result') {
      // Flush any pending text before the tool result
      if (textParts.length) {
        out.push({ role: 'user', content: textParts.join('\n') })
        textParts.length = 0
      }
      // Tool result → OpenAI tool message
      const resultContent = extractToolResultContent(block)
      out.push({
        role: 'tool',
        tool_call_id: block.tool_use_id ?? '',
        content: resultContent,
      })
    }
    // image / document blocks are skipped (Copilot doesn't support them in API)
  }

  if (textParts.length) {
    out.push({ role: 'user', content: textParts.join('\n') })
  }
}

function extractToolResultContent(block: AnthropicContentBlock): string {
  if (typeof block.content === 'string') return block.content
  if (Array.isArray(block.content)) {
    return block.content
      .filter((b) => b.type === 'text')
      .map((b) => b.text ?? '')
      .join('\n')
  }
  return ''
}

function pushAssistantMessage(
  out: OpenAIMessage[],
  msg: AnthropicMessage,
): void {
  if (typeof msg.content === 'string') {
    out.push({ role: 'assistant', content: msg.content })
    return
  }

  let textContent = ''
  const toolCalls: OpenAIToolCall[] = []

  for (const block of msg.content) {
    if (block.type === 'text') {
      textContent += (textContent ? '\n' : '') + (block.text ?? '')
    } else if (block.type === 'tool_use') {
      toolCalls.push({
        id: block.id ?? '',
        type: 'function',
        function: {
          name: block.name ?? '',
          arguments:
            typeof block.input === 'string'
              ? block.input
              : JSON.stringify(block.input ?? {}),
        },
      })
    }
    // Skip thinking blocks — Copilot doesn't support them
  }

  const assistantMsg: OpenAIMessage = {
    role: 'assistant',
    content: textContent || null,
  }
  if (toolCalls.length) assistantMsg.tool_calls = toolCalls
  out.push(assistantMsg)
}

// ════════════════════════════════════════════════════════════════
// RESPONSE TRANSLATION  (OpenAI → Anthropic)
// ════════════════════════════════════════════════════════════════

// ── Non-streaming response ─────────────────────────────────────

interface OpenAICompletion {
  id: string
  choices: Array<{
    index: number
    message: {
      role: string
      content?: string | null
      tool_calls?: OpenAIToolCall[]
    }
    finish_reason: string | null
  }>
  usage?: {
    prompt_tokens: number
    completion_tokens: number
    total_tokens: number
  }
  model?: string
}

export function openAIToAnthropicResponse(
  oai: OpenAICompletion,
  model: string,
): unknown {
  const choice = oai.choices[0]
  if (!choice) {
    return {
      id: `msg_${oai.id}`,
      type: 'message',
      role: 'assistant',
      content: [],
      model,
      stop_reason: 'end_turn',
      usage: { input_tokens: 0, output_tokens: 0 },
    }
  }

  const content: AnthropicContentBlock[] = []

  if (choice.message.content) {
    content.push({ type: 'text', text: choice.message.content })
  }

  if (choice.message.tool_calls) {
    for (const tc of choice.message.tool_calls) {
      let parsedInput: unknown = {}
      try {
        parsedInput = JSON.parse(tc.function.arguments)
      } catch {
        parsedInput = { raw: tc.function.arguments }
      }
      content.push({
        type: 'tool_use',
        id: tc.id,
        name: tc.function.name,
        input: parsedInput,
      })
    }
  }

  const stopReason = mapFinishReason(choice.finish_reason)

  return {
    id: `msg_${oai.id}`,
    type: 'message',
    role: 'assistant',
    content,
    model,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: {
      input_tokens: oai.usage?.prompt_tokens ?? 0,
      output_tokens: oai.usage?.completion_tokens ?? 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    },
  }
}

function mapFinishReason(r: string | null): string {
  switch (r) {
    case 'stop':
      return 'end_turn'
    case 'length':
      return 'max_tokens'
    case 'tool_calls':
      return 'tool_use'
    case 'content_filter':
      return 'end_turn'
    default:
      return 'end_turn'
  }
}

// ════════════════════════════════════════════════════════════════
// STREAMING TRANSLATION  (OpenAI SSE → Anthropic SSE)
// ════════════════════════════════════════════════════════════════

/**
 * Transform an OpenAI SSE ReadableStream into an Anthropic-format SSE
 * ReadableStream that the Anthropic SDK can decode.
 */
export function createAnthropicSSEStream(
  openAIStream: ReadableStream<Uint8Array>,
  model: string,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()

  let contentBlockIndex = 0
  let pendingTextStarted = false
  let inputTokens = 0
  let outputTokens = 0
  // Tracks active tool_call indices → internal content block index
  const activeToolCalls = new Map<number, number>()
  // Buffer for partial SSE lines
  let sseBuffer = ''

  return new ReadableStream<Uint8Array>({
    start(controller) {
      // Emit message_start immediately
      const messageStart = {
        type: 'message_start',
        message: {
          id: `msg_copilot_${Date.now()}`,
          type: 'message',
          role: 'assistant',
          content: [],
          model,
          stop_reason: null,
          stop_sequence: null,
          usage: {
            input_tokens: 0,
            output_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
        },
      }
      controller.enqueue(
        encoder.encode(
          `event: message_start\ndata: ${JSON.stringify(messageStart)}\n\n`,
        ),
      )

      const reader = openAIStream.getReader()

      async function pump(): Promise<void> {
        try {
          while (true) {
            const { value, done } = await reader.read()
            if (done) {
              // Close any open content block
              if (pendingTextStarted || activeToolCalls.size > 0) {
                controller.enqueue(
                  encoder.encode(
                    `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: contentBlockIndex - 1 })}\n\n`,
                  ),
                )
              }
              // Emit message_delta + message_stop
              controller.enqueue(
                encoder.encode(
                  `event: message_delta\ndata: ${JSON.stringify({
                    type: 'message_delta',
                    delta: { stop_reason: 'end_turn', stop_sequence: null },
                    usage: { output_tokens: outputTokens },
                  })}\n\n`,
                ),
              )
              controller.enqueue(
                encoder.encode(
                  `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
                ),
              )
              controller.close()
              return
            }

            // Parse SSE lines from chunk
            sseBuffer += decoder.decode(value, { stream: true })
            const lines = sseBuffer.split('\n')
            // Keep the last incomplete line in the buffer
            sseBuffer = lines.pop() ?? ''

            for (const line of lines) {
              const trimmed = line.trim()
              if (!trimmed || trimmed.startsWith(':')) continue

              if (trimmed.startsWith('data: ')) {
                const dataStr = trimmed.slice(6)
                if (dataStr === '[DONE]') continue

                let chunk: OpenAIStreamChunk
                try {
                  chunk = JSON.parse(dataStr)
                } catch {
                  continue
                }

                // Capture usage if present (some providers send it)
                if (chunk.usage) {
                  inputTokens = chunk.usage.prompt_tokens ?? inputTokens
                  outputTokens =
                    chunk.usage.completion_tokens ?? outputTokens
                }

                const choice = chunk.choices?.[0]
                if (!choice) continue

                const delta = choice.delta

                // ── Text content ──
                if (delta.content) {
                  if (!pendingTextStarted) {
                    // Start a text content block
                    controller.enqueue(
                      encoder.encode(
                        `event: content_block_start\ndata: ${JSON.stringify({
                          type: 'content_block_start',
                          index: contentBlockIndex,
                          content_block: {
                            type: 'text',
                            text: '',
                          },
                        })}\n\n`,
                      ),
                    )
                    pendingTextStarted = true
                  }
                  outputTokens++
                  controller.enqueue(
                    encoder.encode(
                      `event: content_block_delta\ndata: ${JSON.stringify({
                        type: 'content_block_delta',
                        index: contentBlockIndex,
                        delta: {
                          type: 'text_delta',
                          text: delta.content,
                        },
                      })}\n\n`,
                    ),
                  )
                }

                // ── Tool calls ──
                if (delta.tool_calls) {
                  for (const tc of delta.tool_calls) {
                    const tcIdx = tc.index ?? 0

                    if (!activeToolCalls.has(tcIdx)) {
                      // Close previous text block if open
                      if (pendingTextStarted) {
                        controller.enqueue(
                          encoder.encode(
                            `event: content_block_stop\ndata: ${JSON.stringify({
                              type: 'content_block_stop',
                              index: contentBlockIndex,
                            })}\n\n`,
                          ),
                        )
                        contentBlockIndex++
                        pendingTextStarted = false
                      }

                      // Start a new tool_use content block
                      activeToolCalls.set(tcIdx, contentBlockIndex)
                      controller.enqueue(
                        encoder.encode(
                          `event: content_block_start\ndata: ${JSON.stringify({
                            type: 'content_block_start',
                            index: contentBlockIndex,
                            content_block: {
                              type: 'tool_use',
                              id: tc.id ?? `toolu_${Date.now()}_${tcIdx}`,
                              name: tc.function?.name ?? '',
                              input: {},
                            },
                          })}\n\n`,
                        ),
                      )
                    }

                    // Stream argument chunks as input_json_delta
                    if (tc.function?.arguments) {
                      const blockIdx = activeToolCalls.get(tcIdx)!
                      controller.enqueue(
                        encoder.encode(
                          `event: content_block_delta\ndata: ${JSON.stringify({
                            type: 'content_block_delta',
                            index: blockIdx,
                            delta: {
                              type: 'input_json_delta',
                              partial_json: tc.function.arguments,
                            },
                          })}\n\n`,
                        ),
                      )
                    }
                  }
                }

                // ── Finish reason ──
                if (choice.finish_reason) {
                  // Close open blocks
                  if (pendingTextStarted) {
                    controller.enqueue(
                      encoder.encode(
                        `event: content_block_stop\ndata: ${JSON.stringify({
                          type: 'content_block_stop',
                          index: contentBlockIndex,
                        })}\n\n`,
                      ),
                    )
                    contentBlockIndex++
                    pendingTextStarted = false
                  }
                  for (const [, blockIdx] of activeToolCalls) {
                    controller.enqueue(
                      encoder.encode(
                        `event: content_block_stop\ndata: ${JSON.stringify({
                          type: 'content_block_stop',
                          index: blockIdx,
                        })}\n\n`,
                      ),
                    )
                    contentBlockIndex++
                  }
                  activeToolCalls.clear()

                  const stopReason = mapFinishReason(choice.finish_reason)
                  controller.enqueue(
                    encoder.encode(
                      `event: message_delta\ndata: ${JSON.stringify({
                        type: 'message_delta',
                        delta: {
                          stop_reason: stopReason,
                          stop_sequence: null,
                        },
                        usage: { output_tokens: outputTokens },
                      })}\n\n`,
                    ),
                  )
                  controller.enqueue(
                    encoder.encode(
                      `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
                    ),
                  )
                }
              }
            }
          }
        } catch (err) {
          controller.error(err)
        }
      }

      pump()
    },
  })
}

// ── OpenAI stream chunk type ───────────────────────────────────

interface OpenAIStreamChunk {
  id?: string
  choices?: Array<{
    index: number
    delta: {
      role?: string
      content?: string
      tool_calls?: Array<{
        index?: number
        id?: string
        type?: string
        function?: { name?: string; arguments?: string }
      }>
    }
    finish_reason?: string | null
  }>
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    total_tokens?: number
  }
}
