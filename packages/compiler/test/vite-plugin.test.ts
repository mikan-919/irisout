import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { build, createServer } from 'vite-plus'
import { describe, expect, it } from 'vite-plus/test'
import { irisout } from '../../vite-plugin/src/index.ts'

interface FakeServer {
  watcher: { add(files: string[]): void }
  ws: { send(payload: unknown): void }
  moduleGraph: {
    getModuleById(id: string): object | undefined
    invalidateModule(module: object): void
  }
}

function writeProject(files: Record<string, string>): { root: string; entry: string } {
  const root = mkdtempSync(path.join(tmpdir(), 'irisout-vite-plugin-'))
  for (const [relative, source] of Object.entries(files)) {
    const filePath = path.join(root, relative)
    mkdirSync(path.dirname(filePath), { recursive: true })
    writeFileSync(filePath, source)
  }
  return { root, entry: path.join(root, 'main.jsx') }
}

describe('irisout Vite連携', () => {
  it('shares the compiler dependency list with Vite and rebuilds on dependency edits', async () => {
    const project = writeProject({
      'main.jsx': `import { label } from './helper.js'; export function App() { render(<span>{label}</span>); }`,
      'helper.js': `export const label = 'before'`,
    })
    const plugin = irisout({
      entry: project.entry,
      container: '#target',
      virtualModuleId: 'virtual:test-entry',
    })

    const configResolved = plugin.configResolved as unknown as (config: {
      root: string
      command: 'build' | 'serve'
    }) => void
    configResolved({ root: project.root, command: 'build' })

    const addedByBuild: string[] = []
    const buildStart = plugin.buildStart as unknown as (this: {
      addWatchFile(filePath: string): void
    }) => void
    buildStart.call({ addWatchFile: (filePath) => addedByBuild.push(filePath) })

    const helperPath = path.join(project.root, 'helper.js')
    expect(new Set(addedByBuild)).toEqual(new Set([project.entry, helperPath]))

    const addedByServer: string[] = []
    const sent: unknown[] = []
    const invalidated: object[] = []
    const virtualModule = {}
    const server: FakeServer = {
      watcher: { add: (files) => addedByServer.push(...files) },
      ws: { send: (payload) => sent.push(payload) },
      moduleGraph: {
        getModuleById: (id) => (id === resolvedId ? virtualModule : undefined),
        invalidateModule: (module) => invalidated.push(module),
      },
    }
    const configureServer = plugin.configureServer as unknown as (server: FakeServer) => void
    configureServer(server)
    expect(new Set(addedByServer)).toEqual(new Set([project.entry, helperPath]))

    const resolveId = (plugin.resolveId as unknown as { handler: (id: string) => string | null })
      .handler
    const resolvedId = resolveId('virtual:test-entry')
    expect(resolvedId).toBe(path.join(project.root, '.irisout-virtual%3Atest-entry.js'))

    const transformIndexHtml = plugin.transformIndexHtml as unknown as (html: string) => string
    expect(transformIndexHtml('<div id="target"><!--irisout-html--></div>')).toContain(
      '<span data-iris-id="m0">before</span>',
    )

    const load = plugin.load as unknown as (
      id: string,
    ) => { code: string; map: { version: number } } | null
    const initialModule = load(resolvedId!)
    expect(initialModule?.code).toContain('document.querySelector("#target")')
    expect(initialModule?.map.version).toBe(3)

    writeFileSync(helperPath, `export const label = 'after'`)
    const handleHotUpdate = plugin.handleHotUpdate as unknown as (context: {
      file: string
      server: FakeServer
    }) => Promise<unknown>
    expect(await handleHotUpdate({ file: helperPath, server })).toEqual([])
    expect(sent).toEqual([{ type: 'full-reload', path: '*' }])
    expect(invalidated).toEqual([virtualModule])
    expect(transformIndexHtml('<!--irisout-html-->')).toContain(
      '<span data-iris-id="m0">after</span>',
    )

    writeFileSync(path.join(project.root, 'main.jsx'), `export function App() { render(<span>`)
    await expect(handleHotUpdate({ file: project.entry, server })).rejects.toThrow(/compile:/)
    expect(transformIndexHtml('<!--irisout-html-->')).toContain(
      '<span data-iris-id="m0">after</span>',
    )

    writeFileSync(
      path.join(project.root, 'main.jsx'),
      `export function App() { render(<span>fixed</span>); }`,
    )
    expect(await handleHotUpdate({ file: project.entry, server })).toEqual([])
    expect(sent).toEqual([
      { type: 'full-reload', path: '*' },
      { type: 'full-reload', path: '*' },
    ])
    expect(invalidated).toEqual([virtualModule, virtualModule])
    expect(transformIndexHtml('<!--irisout-html-->')).toContain('>fixed</span>')
  })

  it('uses a NUL virtual id during development', () => {
    const project = writeProject({
      'main.jsx': `export function App() { render(<span>ready</span>); }`,
    })
    const plugin = irisout({ entry: project.entry })
    const configResolved = plugin.configResolved as unknown as (config: {
      root: string
      command: 'build' | 'serve'
    }) => void
    configResolved({ root: project.root, command: 'serve' })

    const resolveId = (plugin.resolveId as unknown as { handler: (id: string) => string | null })
      .handler
    expect(resolveId('virtual:irisout-entry')).toBe('\0virtual:irisout-entry')

    const load = plugin.load as unknown as (id: string) => { code: string } | null
    expect(load('\0virtual:irisout-entry')?.code).toContain('hydrateComponent')
  })

  it('ignores files outside the compiler dependency graph', async () => {
    const project = writeProject({
      'main.jsx': `export function App() { render(<span>ready</span>); }`,
    })
    const plugin = irisout({ entry: project.entry })
    const configResolved = plugin.configResolved as unknown as (config: { root: string }) => void
    configResolved({ root: project.root })
    const buildStart = plugin.buildStart as unknown as (this: {
      addWatchFile(filePath: string): void
    }) => void
    buildStart.call({ addWatchFile: () => {} })

    const sent: unknown[] = []
    const server: FakeServer = {
      watcher: { add: () => {} },
      ws: { send: (payload) => sent.push(payload) },
      moduleGraph: { getModuleById: () => undefined, invalidateModule: () => {} },
    }
    const handleHotUpdate = plugin.handleHotUpdate as unknown as (context: {
      file: string
      server: FakeServer
    }) => Promise<unknown>
    expect(
      await handleHotUpdate({ file: path.join(project.root, 'unrelated.js'), server }),
    ).toBeUndefined()
    expect(sent).toHaveLength(0)
  })

  it('入口と依存moduleの相対資源importを各ファイルの位置から解決する', async () => {
    const project = writeProject({
      'src/App.jsx': `import './app.css'; import { Card } from './components/Card.jsx'; export function App() { render(<Card />); }`,
      'src/app.css': '.app { color: rgb(1, 2, 3); }',
      'src/components/Card.jsx': `import './card.css'; export function Card() { render(<p>card</p>); }`,
      'src/components/card.css': '.card { color: rgb(4, 5, 6); }',
      // 仮想moduleの位置から解決すると、これらの同名ファイルを黙って読み込む。
      'app.css': '.decoy-app { color: rgb(9, 9, 9); }',
      'src/card.css': '.decoy-card { color: rgb(9, 9, 9); }',
      'index.html':
        '<!doctype html><div id="app"><!--irisout-html--></div><script type="module" src="/main.js"></script>',
      'main.js': "import 'virtual:irisout-entry'\n",
    })
    const config = {
      configFile: false as const,
      root: project.root,
      logLevel: 'silent' as const,
      plugins: [irisout({ entry: 'src/App.jsx' })],
      resolve: {
        alias: {
          'irisout/runtime': path.resolve(import.meta.dirname, '../../runtime/src/index.ts'),
        },
      },
    }
    await build({ ...config, build: { outDir: 'dist' } })
    const assets = path.join(project.root, 'dist', 'assets')
    const styles = readdirSync(assets)
      .filter((file) => file.endsWith('.css'))
      .map((file) => readFileSync(path.join(assets, file), 'utf8'))
      .join('\n')
    expect(styles).toContain('.app{color:#010203}')
    expect(styles).toContain('.card{color:#040506}')
    expect(styles).not.toContain('decoy')

    const server = await createServer({
      ...config,
      plugins: [irisout({ entry: 'src/App.jsx' })],
      server: { middlewareMode: true, ws: false },
    })
    try {
      const entry = await server.transformRequest('virtual:irisout-entry')
      expect(entry?.code).toContain('import "/src/app.css"')
      expect(entry?.code).toContain('import "/src/components/card.css"')
    } finally {
      await server.close()
    }
  })
})
