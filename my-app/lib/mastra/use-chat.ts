'use client'

import { useCallback, useState } from 'react'

import type {
  ChatMessage,
  ChatMessagePart,
  ChatStreamEvent,
  ToolPart,
} from './chat-message'

type SendMessage = {
  text: string
  metadata?: Record<string, unknown>
}

function updateAssistant(
  messages: ChatMessage[],
  messageId: string,
  update: (parts: ChatMessagePart[]) => ChatMessagePart[],
) {
  return messages.map((message) =>
    message.id === messageId ? { ...message, parts: update(message.parts) } : message,
  )
}

function appendText(parts: ChatMessagePart[], type: 'text' | 'reasoning', delta: string) {
  const last = parts.at(-1)
  if (last?.type === type) {
    return [
      ...parts.slice(0, -1),
      { ...last, text: last.text + delta, ...(type === 'reasoning' ? { state: 'streaming' } : {}) },
    ] as ChatMessagePart[]
  }
  return [
    ...parts,
    type === 'text'
      ? { type, text: delta }
      : { type, text: delta, state: 'streaming' },
  ] as ChatMessagePart[]
}

function upsertTool(parts: ChatMessagePart[], tool: ToolPart) {
  const index = parts.findIndex(
    (part) => part.type.startsWith('tool-') && 'toolCallId' in part && part.toolCallId === tool.toolCallId,
  )
  if (index < 0) return [...parts, tool]
  return parts.map((part, partIndex) => partIndex === index ? { ...part, ...tool } : part)
}

export function useMastraChat({
  chatId,
  initialMessages,
}: {
  chatId: string
  initialMessages: ChatMessage[]
}) {
  const [messages, setMessages] = useState(initialMessages)
  const [status, setStatus] = useState<'ready' | 'submitted' | 'streaming'>('ready')

  const sendMessage = useCallback(async ({ text, metadata }: SendMessage) => {
    const userMessage: ChatMessage = {
      id: crypto.randomUUID(),
      role: 'user',
      parts: [{ type: 'text', text }],
      metadata,
    }
    setMessages((current) => [...current, userMessage])
    setStatus('submitted')

    try {
      const response = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chatId, message: userMessage }),
      })
      if (!response.ok || !response.body) {
        const body = await response.json().catch(() => null)
        throw new Error(body?.error || 'Generation failed.')
      }

      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      let assistantId = ''

      while (true) {
        const { value, done } = await reader.read()
        buffer += decoder.decode(value, { stream: !done })
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''

        for (const line of lines) {
          if (!line) continue
          const event = JSON.parse(line) as ChatStreamEvent
          if (event.type === 'start') {
            assistantId = event.messageId
            setMessages((current) => [
              ...current,
              { id: assistantId, role: 'assistant', parts: [] },
            ])
            setStatus('streaming')
          } else if (event.type === 'text-delta') {
            setMessages((current) => updateAssistant(
              current,
              assistantId,
              (parts) => appendText(parts, 'text', event.delta),
            ))
          } else if (event.type === 'reasoning-delta') {
            setMessages((current) => updateAssistant(
              current,
              assistantId,
              (parts) => appendText(parts, 'reasoning', event.delta),
            ))
          } else if (event.type === 'tool-input') {
            setMessages((current) => updateAssistant(current, assistantId, (parts) =>
              upsertTool(parts, {
                type: `tool-${event.toolName}`,
                toolCallId: event.toolCallId,
                state: 'input-available',
                input: event.input,
              }),
            ))
          } else if (event.type === 'tool-output') {
            setMessages((current) => updateAssistant(current, assistantId, (parts) =>
              upsertTool(parts, {
                type: `tool-${event.toolName}`,
                toolCallId: event.toolCallId,
                state: 'output-available',
                output: event.output,
              }),
            ))
          } else if (event.type === 'tool-error') {
            setMessages((current) => updateAssistant(current, assistantId, (parts) =>
              upsertTool(parts, {
                type: `tool-${event.toolName}`,
                toolCallId: event.toolCallId,
                state: 'output-error',
                errorText: event.error,
              }),
            ))
          } else if (event.type === 'error') {
            throw new Error(event.error)
          }
        }
        if (done) break
      }
    } catch (error) {
      const text = error instanceof Error ? error.message : 'Generation failed.'
      setMessages((current) => [
        ...current,
        { id: crypto.randomUUID(), role: 'assistant', parts: [{ type: 'text', text }] },
      ])
    } finally {
      setStatus('ready')
    }
  }, [chatId])

  return { messages, sendMessage, status }
}
