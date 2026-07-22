import { xai } from '@ai-sdk/xai'

const DEFAULT_XAI_MODEL = 'grok-4.5'

export function getModel() {
  return xai(process.env.XAI_MODEL ?? DEFAULT_XAI_MODEL)
}
