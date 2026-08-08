export type TextPart = { type: 'text'; text: string }
export type ReasoningPart = {
  type: 'reasoning'
  text: string
  state?: 'streaming' | 'done'
}
export type FilePart = {
  type: 'file'
  mediaType: string
  filename?: string
  url: string
}
export type ToolPart = {
  type: `tool-${string}`
  toolCallId: string
  state:
    | 'input-streaming'
    | 'input-available'
    | 'output-available'
    | 'output-error'
  input?: unknown
  output?: unknown
  errorText?: string
}
export type ChatMessagePart =
  | TextPart
  | ReasoningPart
  | FilePart
  | ToolPart
  | { type: 'step-start'; [key: string]: unknown }

export type ChatMessage = {
  id: string
  role: 'user' | 'assistant' | 'system'
  parts: ChatMessagePart[]
  metadata?: Record<string, unknown>
}

export type ChatStreamEvent =
  | { type: 'start'; messageId: string }
  | { type: 'text-delta'; id: string; delta: string }
  | { type: 'reasoning-delta'; id: string; delta: string }
  | { type: 'tool-input'; toolCallId: string; toolName: string; input: unknown }
  | { type: 'tool-output'; toolCallId: string; toolName: string; output: unknown }
  | { type: 'tool-error'; toolCallId: string; toolName: string; error: string }
  | { type: 'finish' }
  | { type: 'error'; error: string }

/** Convert the browser contract at the single Mastra input boundary. */
export function toMastraInputMessage(message: ChatMessage): MastraDBMessage {
  const parts = message.parts.flatMap((part): MastraMessagePart[] => {
    if (part.type === 'text') return [part]
    if (part.type === 'file') {
      return [{ type: 'file', mimeType: part.mediaType, data: part.url }]
    }
    return []
  })

  return {
    id: message.id,
    role: message.role,
    createdAt: new Date(),
    content: { format: 2, parts, metadata: message.metadata },
  }
}

export function isTextPart(part: ChatMessagePart): part is TextPart {
  return part.type === 'text'
}

export function isReasoningPart(part: ChatMessagePart): part is ReasoningPart {
  return part.type === 'reasoning'
}

export function isToolPart(part: ChatMessagePart): part is ToolPart {
  return part.type.startsWith('tool-') && 'toolCallId' in part
}

export function getToolName(part: ToolPart) {
  return part.type.slice('tool-'.length)
}
import type { MastraDBMessage, MastraMessagePart } from '@mastra/core/agent'
