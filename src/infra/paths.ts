import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export interface AppPaths {
  dataDir: string
  botsDir: string
  feishuDir: string
  feishuBinDir: string
  connectorsFile: string
  stateDir: string
  dbFile: string
  locksDir: string
  docsDir: string
}

export function resolveDocsDir(): string {
  const here = dirname(fileURLToPath(import.meta.url))
  // Works both from src/infra/paths.ts (../../docs) and bundled lib/server.js (../docs)
  const fromSrc = resolve(here, '../../docs')
  const fromLib = resolve(here, '../docs')
  return here.endsWith('/lib') || here.endsWith('\\lib') ? fromLib : fromSrc
}

export function resolveAppPaths(customDataDir?: string): AppPaths {
  const dataDir = resolve(customDataDir || process.env.GO_BOTS_DATA_DIR || join(homedir(), '.go-bots'))
  return {
    dataDir,
    botsDir: join(dataDir, 'bots'),
    feishuDir: join(dataDir, 'feishu'),
    feishuBinDir: join(dataDir, 'bin'),
    connectorsFile: join(dataDir, 'connectors.json'),
    stateDir: join(dataDir, 'state'),
    dbFile: join(dataDir, 'state', 'go-bots.sqlite'),
    locksDir: join(dataDir, 'state', 'locks'),
    docsDir: resolveDocsDir(),
  }
}

export function ensureAppDirs(paths: AppPaths): void {
  mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 })
  mkdirSync(paths.botsDir, { recursive: true, mode: 0o700 })
  mkdirSync(paths.feishuDir, { recursive: true, mode: 0o700 })
  mkdirSync(paths.feishuBinDir, { recursive: true, mode: 0o700 })
  mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 })
  mkdirSync(paths.locksDir, { recursive: true, mode: 0o700 })
}
