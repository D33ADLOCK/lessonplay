import { beforeEach, describe, expect, it, vi } from 'vitest'

const { xaiMock } = vi.hoisted(() => ({
  xaiMock: vi.fn((model: string) => ({ model })),
}))

vi.mock('@ai-sdk/xai', () => ({
  xai: xaiMock,
}))

describe('getModel', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    delete process.env.XAI_MODEL
  })

  it('uses Grok 4.5 by default', async () => {
    const { getModel } = await import('@/lib/agent/model')

    getModel()

    expect(xaiMock).toHaveBeenCalledWith('grok-4.5')
  })

  it('allows the deployed model to be configured', async () => {
    process.env.XAI_MODEL = 'grok-build-0.1'
    const { getModel } = await import('@/lib/agent/model')

    getModel()

    expect(xaiMock).toHaveBeenCalledWith('grok-build-0.1')
  })
})
