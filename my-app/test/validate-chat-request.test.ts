import { describe, expect, it } from 'vitest'

import {
  MAX_PAYLOAD_BYTES,
  validateChatRequest,
} from '@/lib/agent/validate-chat-request'
import type { ChatMessage } from '@/lib/mastra/chat-message'

function userText(text: string): ChatMessage {
  return { id: `u-${text}`, role: 'user', parts: [{ type: 'text', text }] }
}

describe('validateChatRequest', () => {
  it('accepts one well-formed user turn', () => {
    const result = validateChatRequest({ message: userText('make a game') })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.message.parts[0]).toMatchObject({
        type: 'text',
        text: 'make a game',
      })
    }
  })

  it('rejects missing and malformed turns', () => {
    expect(validateChatRequest({ message: undefined })).toEqual({
      ok: false,
      error: 'Invalid message format',
    })
    expect(validateChatRequest({ message: [] })).toEqual({
      ok: false,
      error: 'Invalid message format',
    })
    expect(validateChatRequest({
      message: { role: 'user', parts: 'not-an-array' },
    })).toEqual({ ok: false, error: 'Invalid message format' })
  })

  it('rejects assistant and empty-text turns', () => {
    expect(validateChatRequest({
      message: { id: 'a', role: 'assistant', parts: [{ type: 'text', text: 'x' }] },
    })).toEqual({ ok: false, error: 'Invalid message format' })
    expect(validateChatRequest({ message: userText('') })).toEqual({
      ok: false,
      error: 'Invalid message format',
    })
  })

  it('rejects payloads above the size limit', () => {
    expect(validateChatRequest({
      message: userText('x'.repeat(MAX_PAYLOAD_BYTES)),
    })).toEqual({ ok: false, error: 'Payload too large' })
  })
})
