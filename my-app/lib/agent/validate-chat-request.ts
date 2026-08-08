import { z } from 'zod'

import type { ChatMessage } from '@/lib/mastra/chat-message'

export const MAX_PAYLOAD_BYTES = 2_000_000

const messageSchema = z.object({
  id: z.string().min(1).max(255),
  role: z.literal('user'),
  parts: z
    .array(z.object({ type: z.literal('text'), text: z.string().min(1) }))
    .min(1)
    .max(10),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type ValidateChatRequestResult =
  | { ok: true; message: ChatMessage }
  | { ok: false; error: string }

export function validateChatRequest(input: {
  message: unknown
}): ValidateChatRequestResult {
  const serialized = JSON.stringify(input.message)
  if (serialized && Buffer.byteLength(serialized) > MAX_PAYLOAD_BYTES) {
    return { ok: false, error: 'Payload too large' }
  }

  const parsed = messageSchema.safeParse(input.message)
  return parsed.success
    ? { ok: true, message: parsed.data }
    : { ok: false, error: 'Invalid message format' }
}
