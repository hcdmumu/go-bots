import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { defineConfig } from 'tsdown'

const rawCss = {
  name: 'raw-css',
  resolveId(source: string, importer?: string) {
    return source.endsWith('?raw') && importer ? resolve(dirname(importer), source) : undefined
  },
  load(id: string) {
    if (!id.endsWith('?raw')) return undefined
    const file = id.slice(0, -4)
    return {
      code: `export default ${JSON.stringify(readFileSync(file, 'utf8'))}`,
      moduleType: 'js' as const,
    }
  },
}

export default defineConfig([
  {
    entry: { server: 'src/index.ts' },
    outDir: 'lib',
    format: 'esm',
    fixedExtension: false,
    platform: 'node',
    target: 'node22.19',
    dts: false,
    clean: true,
    deps: { neverBundle: ['zod', 'proper-lockfile'] },
  },
  {
    entry: { web: 'src/web/index.tsx' },
    outDir: 'lib',
    format: 'esm',
    fixedExtension: false,
    platform: 'browser',
    target: 'es2022',
    dts: false,
    clean: false,
    plugins: [rawCss],
    deps: { alwaysBundle: [/.*/], onlyBundle: false },
    env: { NODE_ENV: 'production' },
    outputOptions: { entryFileNames: 'web.js' },
  },
])
