import { createRequire } from 'node:module'
import path from 'node:path'

/**
 * The one Vite SSR configuration the build workers share.
 *
 * Two very different callers use it, and the difference matters:
 *
 * - the *extractor* points it at a draft's temp directory and loads generated
 *   modules with it (untrusted),
 * - the *judge* points it at the app itself and loads only `@learn-loop/core`
 *   (trusted — no generated module is ever resolved through it).
 *
 * Keeping one factory means the aliases the two see cannot drift apart, which
 * is what would let a game validate against a different core than it builds
 * against.
 */
export async function createLearnLoopSsrServer({ appRoot, workspaceRoot, root }) {
  const learnLoopCoreRoot = path.join(workspaceRoot, 'packages', 'learn-loop-core')
  const learnLoopTemplateRoot = path.join(workspaceRoot, 'packages', 'learn-loop-template')
  const appRequire = createRequire(path.join(appRoot, 'package.json'))
  const reactEntry = appRequire.resolve('react')
  const reactJsxRuntimeEntry = appRequire.resolve('react/jsx-runtime')
  const reactJsxDevRuntimeEntry = appRequire.resolve('react/jsx-dev-runtime')
  const reactDomEntry = appRequire.resolve('react-dom')
  const reactDomClientEntry = appRequire.resolve('react-dom/client')

  const { createServer } = await import('vite')

  return createServer({
    root,
    configFile: false,
    logLevel: 'silent',
    appType: 'custom',
    server: { middlewareMode: true, hmr: false, watch: null },
    resolve: {
      alias: [
        {
          find: '@learn-loop/core/ui/styles.css',
          replacement: path.join(learnLoopCoreRoot, 'src', 'ui', 'sandboxLab.css'),
        },
        {
          find: '@learn-loop/core/ui/experiment.css',
          replacement: path.join(learnLoopCoreRoot, 'src', 'ui', 'experimentLab.css'),
        },
        {
          find: '@learn-loop/template/styles.css',
          replacement: path.join(learnLoopTemplateRoot, 'src', 'styles.css'),
        },
        {
          find: '@learn-loop/template',
          replacement: path.join(learnLoopTemplateRoot, 'src', 'index.ts'),
        },
        {
          find: '@learn-loop/core/ui',
          replacement: path.join(learnLoopCoreRoot, 'src', 'ui', 'index.ts'),
        },
        {
          find: '@learn-loop/core',
          replacement: path.join(learnLoopCoreRoot, 'src', 'index.ts'),
        },
        { find: 'react/jsx-runtime.js', replacement: reactJsxRuntimeEntry },
        { find: 'react/jsx-runtime', replacement: reactJsxRuntimeEntry },
        { find: 'react/jsx-dev-runtime.js', replacement: reactJsxDevRuntimeEntry },
        { find: 'react/jsx-dev-runtime', replacement: reactJsxDevRuntimeEntry },
        { find: 'react', replacement: reactEntry },
        { find: 'react-dom/client.js', replacement: reactDomClientEntry },
        { find: 'react-dom/client', replacement: reactDomClientEntry },
        { find: 'react-dom', replacement: reactDomEntry },
      ],
    },
  })
}

/** Absolute path of `@learn-loop/core`'s source barrel. */
export function learnLoopCoreEntry(workspaceRoot) {
  return path.join(workspaceRoot, 'packages', 'learn-loop-core', 'src', 'index.ts')
}
