import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: {
      '@': resolve(__dirname, '.'),
      // `server-only` throws when imported outside a Server Component context;
      // stub it so server modules can be unit tested directly.
      'server-only': resolve(__dirname, 'test/stubs/server-only.ts'),
    },
  },
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    // The bundler and publish-gate suites run real Vite builds, which take well
    // over the 5s default on a cold CI runner even though they finish in about
    // a second on a warm local machine. Time out on a genuine hang, not on a
    // slower-than-usual build.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
})
