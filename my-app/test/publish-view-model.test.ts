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

  it('reports execution errors and missing preview URLs', () => {
    expect(toPublishViewModel(toolPart({
      type: 'tool-publishLearnLoopGame',
      toolCallId: 'threw',
      state: 'output-error',
      errorText: 'sandbox timed out',
    }))).toMatchObject({ status: 'failed', error: 'sandbox timed out' })

    expect(toPublishViewModel(toolPart({
      type: 'tool-publishLearnLoopGame',
      toolCallId: 'unknown',
      state: 'output-error',
    }))).toMatchObject({
      status: 'failed',
      error: 'The publisher returned an unknown error.',
    })

    expect(toPublishViewModel(toolPart({
      type: 'tool-publishLearnLoopGame',
      toolCallId: 'no-url',
      state: 'output-available',
      output: { ok: true },
    }))).toMatchObject({
      status: 'failed',
      error: 'Publishing completed without a preview URL.',
    })
  })

  it('keeps old published previews readable after the Mastra migration', () => {
    expect(toPublishViewModel(toolPart({
      type: 'tool-publishGame',
      toolCallId: 'legacy',
      state: 'output-available',
      output: { demoUrl: 'https://cdn.example/legacy.html' },
    }))).toMatchObject({
      status: 'succeeded',
      demoUrl: 'https://cdn.example/legacy.html',
    })
  })
})
