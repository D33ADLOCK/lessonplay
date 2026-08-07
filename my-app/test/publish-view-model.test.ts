import { describe, expect, it } from 'vitest'

import { toPublishViewModel } from '@/lib/agent/publish-view-model'
import type { ToolPart } from '@/lib/mastra/chat-message'

function toolPart(part: Record<string, unknown>) {
  return part as ToolPart
}

describe('toPublishViewModel', () => {
  it('normalizes running, successful, and failed Mastra tool parts', () => {
    expect(toPublishViewModel(toolPart({
      type: 'tool-publishLearnLoopGame',
      toolCallId: 'running',
      state: 'input-available',
      input: { title: 'Lab' },
    }))).toMatchObject({ status: 'running', title: 'Building game...' })

    expect(toPublishViewModel(toolPart({
      type: 'tool-publishLearnLoopGame',
      toolCallId: 'success',
      state: 'output-available',
      output: { ok: true, demoUrl: 'https://cdn.example/lab.html' },
    }))).toMatchObject({
      status: 'succeeded',
      demoUrl: 'https://cdn.example/lab.html',
    })

    expect(toPublishViewModel(toolPart({
      type: 'tool-publishLearnLoopGame',
      toolCallId: 'failed',
      state: 'output-available',
      output: { ok: false, error: 'Build failed its gate' },
    }))).toMatchObject({ status: 'failed', error: 'Build failed its gate' })
  })

  it('ignores unrelated tools', () => {
    expect(toPublishViewModel(toolPart({
      type: 'tool-workspaceReadFile',
      toolCallId: 'other',
      state: 'output-available',
    }))).toBeUndefined()
  })
})
