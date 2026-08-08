import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  GATE_CHANNEL_REQUEST_PATH_ENV,
  readGateChannelRequest,
} from '@/lib/agent/gate-channel.mjs'

describe('gate request channel', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('fails fast when a declared private request file is unreadable', async () => {
    vi.stubEnv(GATE_CHANNEL_REQUEST_PATH_ENV, '/tmp/lessonplay-missing-gate-request')

    await expect(readGateChannelRequest()).resolves.toBeNull()
  })
})
