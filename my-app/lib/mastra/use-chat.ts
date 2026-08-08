'use client'

import { useCallback, useEffect, useRef, useState } from 'react'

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

export type ChatStatus = 'ready' | 'submitted' | 'streaming' | 'error'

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
  const [status, setStatus] = useState<ChatStatus>('ready')
  const activeRequest = useRef<AbortController | null>(null)

  useEffect(() => () => activeRequest.current?.abort(), [])

  const sendMessage = useCallback(async ({ text, metadata }: SendMessage) => {
    activeRequest.current?.abort()
    const abortController = new AbortController()
    activeRequest.current = abortController
    const userMessage: ChatMessage = {
      id: crypto.randomUUID(),
      role: 'user',
      parts: [{ type: 'text', text }],
      metadata,
    }
    setMessages((current) => [...current, userMessage])
    setStatus('submitted')

    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    let deltaTimer: ReturnType<typeof setTimeout> | undefined
    const pendingDeltas: Array<{ type: 'text' | 'reasoning'; delta: string }> = []
    const flushDeltas = () => {
      if (deltaTimer) clearTimeout(deltaTimer)
      deltaTimer = undefined
      if (pendingDeltas.length === 0 || !assistantId) return
      const deltas = pendingDeltas.splice(0)
      setMessages((current) => updateAssistant(current, assistantId, (parts) =>
        deltas.reduce(
          (updated, delta) => appendText(updated, delta.type, delta.delta),
          parts,
        ),
      ))
    }
    const queueDelta = (type: 'text' | 'reasoning', delta: string) => {
      pendingDeltas.push({ type, delta })
      deltaTimer ??= setTimeout(flushDeltas, 50)
    }
    let assistantId = ''

    try {
      const response = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chatId, message: userMessage }),
        signal: abortController.signal,
      })
      if (!response.ok || !response.body) {
        const body = await response.json().catch(() => null)
        throw new Error(body?.error || 'Generation failed.')
      }

      reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''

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
            queueDelta('text', event.delta)
          } else if (event.type === 'reasoning-delta') {
            queueDelta('reasoning', event.delta)
          } else if (event.type === 'tool-input') {
            flushDeltas()
            setMessages((current) => updateAssistant(current, assistantId, (parts) =>
              upsertTool(parts, {
                type: `tool-${event.toolName}`,
                toolCallId: event.toolCallId,
                state: 'input-available',
                input: event.input,
              }),
            ))
          } else if (event.type === 'tool-output') {
            flushDeltas()
            setMessages((current) => updateAssistant(current, assistantId, (parts) =>
              upsertTool(parts, {
                type: `tool-${event.toolName}`,
                toolCallId: event.toolCallId,
                state: 'output-available',
                output: event.output,
              }),
            ))
          } else if (event.type === 'tool-error') {
            flushDeltas()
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
      flushDeltas()
    } catch (error) {
      if (abortController.signal.aborted) return
      const text = error instanceof Error ? error.message : 'Generation failed.'
      setMessages((current) => [
        ...current,
        { id: crypto.randomUUID(), role: 'assistant', parts: [{ type: 'text', text }] },
      ])
    } finally {
      if (deltaTimer) clearTimeout(deltaTimer)
      if (!abortController.signal.aborted) flushDeltas()
      await reader?.cancel().catch(() => {})
      if (activeRequest.current === abortController) {
        activeRequest.current = null
        setStatus('ready')
      }
    }
  }, [chatId])

  return { messages, sendMessage, status }
}
