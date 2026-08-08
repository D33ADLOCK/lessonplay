import { describe, expect, it, vi } from 'vitest'

import { toChatStreamResponse } from '@/lib/mastra/chat-stream'

describe('Mastra chat stream', () => {
  it('forwards native text and tool chunks and runs cleanup', async () => {
    const chunks = [
      { type: 'text-delta', payload: { id: 'text-1', text: 'Building' } },
      {
        type: 'tool-call',
        payload: { toolCallId: 'call-1', toolName: 'writeLearnLoopFiles', args: { kind: 'sandbox-lab' } },
      },
      {
        type: 'tool-result',
        payload: { toolCallId: 'call-1', toolName: 'writeLearnLoopFiles', result: { ok: true } },
      },
    ]
    const cleanup = vi.fn().mockResolvedValue(undefined)
    const result = {
      messageId: 'assistant-1',
      fullStream: new ReadableStream({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk)
          controller.close()
        },
      }),
    }

    const response = toChatStreamResponse(result as never, cleanup)
    const events = (await response.text()).trim().split('\n').map((line) => JSON.parse(line))

    expect(events).toEqual([
      { type: 'start', messageId: 'assistant-1' },
      { type: 'text-delta', id: 'text-1', delta: 'Building' },
      {
        type: 'tool-input',
        toolCallId: 'call-1',
        toolName: 'writeLearnLoopFiles',
        input: { kind: 'sandbox-lab' },
      },
      {
        type: 'tool-output',
        toolCallId: 'call-1',
        toolName: 'writeLearnLoopFiles',
        output: { ok: true },
      },
      { type: 'finish' },
    ])
    expect(cleanup).toHaveBeenCalledOnce()
  })

  it('reports stream failures and still runs cleanup', async () => {
    const cleanup = vi.fn().mockResolvedValue(undefined)
    const result = {
      messageId: 'assistant-error',
      fullStream: new ReadableStream({
        start(controller) {
          controller.error(new Error('model disconnected'))
        },
      }),
    }

    const response = toChatStreamResponse(result as never, cleanup)
    const events = (await response.text()).trim().split('\n').map((line) => JSON.parse(line))

    expect(events).toEqual([
      { type: 'start', messageId: 'assistant-error' },
      { type: 'error', error: 'model disconnected' },
    ])
    expect(cleanup).toHaveBeenCalledOnce()
  })
})
