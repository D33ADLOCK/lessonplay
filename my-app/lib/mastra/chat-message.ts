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
