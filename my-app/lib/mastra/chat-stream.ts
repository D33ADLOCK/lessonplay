import type { MastraModelOutput } from '@mastra/core/stream'

import type { ChatStreamEvent } from './chat-message'

const encoder = new TextEncoder()

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'Generation failed.'
}

function eventForChunk(chunk: any): ChatStreamEvent | undefined {
  const payload = chunk?.payload

  switch (chunk?.type) {
    case 'text-delta':
      return { type: 'text-delta', id: payload.id, delta: payload.text }
    case 'reasoning-delta':
      return { type: 'reasoning-delta', id: payload.id, delta: payload.text }
    case 'tool-call':
      return {
        type: 'tool-input',
        toolCallId: payload.toolCallId,
        toolName: payload.toolName,
        input: payload.args,
      }
    case 'tool-result':
      return {
        type: 'tool-output',
        toolCallId: payload.toolCallId,
        toolName: payload.toolName,
        output: payload.result,
      }
    case 'tool-error':
      return {
        type: 'tool-error',
        toolCallId: payload.toolCallId,
        toolName: payload.toolName,
        error: errorMessage(payload.error),
      }
    case 'error':
      return { type: 'error', error: errorMessage(payload.error) }
  }
}

function encode(event: ChatStreamEvent) {
  return encoder.encode(`${JSON.stringify(event)}\n`)
}

export function toChatStreamResponse(
  result: MastraModelOutput,
  onDone: () => Promise<void>,
) {
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(encode({ type: 'start', messageId: result.messageId }))

      try {
        for await (const chunk of result.fullStream) {
          const event = eventForChunk(chunk)
          if (event) controller.enqueue(encode(event))
        }
        controller.enqueue(encode({ type: 'finish' }))
      } catch (error) {
        controller.enqueue(encode({ type: 'error', error: errorMessage(error) }))
      } finally {
        await onDone().catch(() => {})
        controller.close()
      }
    },
  })

  return new Response(stream, {
    headers: {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}
