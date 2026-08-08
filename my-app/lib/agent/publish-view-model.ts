import {
  getToolName,
  isToolPart,
  type ChatMessage,
  type ToolPart,
} from '@/lib/mastra/chat-message'

export const PUBLISH_LEARN_LOOP_GAME_TOOL = 'publishLearnLoopGame'
const LEGACY_PUBLISH_GAME_TOOL = 'publishGame'

export type PublishToolName =
  | typeof PUBLISH_LEARN_LOOP_GAME_TOOL
  | typeof LEGACY_PUBLISH_GAME_TOOL

export type PublishViewModel = {
  tool: PublishToolName
  status: 'running' | 'succeeded' | 'failed'
  title: string
  demoUrl?: string
  error?: string
}

function isPublishToolName(toolName: string): toolName is PublishToolName {
  return toolName === PUBLISH_LEARN_LOOP_GAME_TOOL || toolName === LEGACY_PUBLISH_GAME_TOOL
}

function readStringProperty(value: unknown, property: string) {
  if (!value || typeof value !== 'object' || !(property in value)) {
    return undefined
  }

  const candidate = (value as Record<string, unknown>)[property]
  return typeof candidate === 'string' && candidate.trim().length > 0
    ? candidate
    : undefined
}

function didOutputFail(output: unknown) {
  return Boolean(
    output &&
      typeof output === 'object' &&
      'ok' in output &&
      (output as { ok?: unknown }).ok === false,
  )
}

export function toPublishViewModel(
  part: ToolPart,
): PublishViewModel | undefined {
  const tool = getToolName(part)
  if (!isPublishToolName(tool)) return undefined

  if (part.state === 'output-error') {
    return {
      tool,
      status: 'failed',
      title: 'Build failed',
      error: part.errorText || 'The publisher returned an unknown error.',
    }
  }

  if (part.state === 'output-available') {
    if (didOutputFail(part.output)) {
      return {
        tool,
        status: 'failed',
        title: 'Build failed',
        error:
          readStringProperty(part.output, 'error') ||
          'The publisher returned an unknown error.',
      }
    }

    const demoUrl = readStringProperty(part.output, 'demoUrl')
    if (!demoUrl) {
      return {
        tool,
        status: 'failed',
        title: 'Build failed',
        error: 'Publishing completed without a preview URL.',
      }
    }

    return {
      tool,
      status: 'succeeded',
      title: 'Published successfully',
      demoUrl,
    }
  }

  return {
    tool,
    status: 'running',
    title: 'Building game...',
  }
}

export function selectLatestPublishedDemoUrl(
  messages: ChatMessage[],
): string | undefined {
  let latest: string | undefined

  for (const message of messages) {
    for (const part of message.parts) {
      if (!isToolPart(part)) continue

      const publish = toPublishViewModel(part)
      if (publish?.status === 'succeeded') {
        latest = publish.demoUrl
      }
    }
  }

  return latest
}
