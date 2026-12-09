import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createReadStream, existsSync } from 'node:fs'
import { readdir, readFile, realpath, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { executable, sameDirectory } from '../infra/executable.ts'
import { redactSecret } from '../infra/text.ts'
import {
  NativeSessionMissing,
  NativeSessionUnavailable,
  type HistoryView,
  type NativeDeleteResult,
  type ResolvedProfile,
} from './types.ts'

const execFileAsync = promisify(execFile)

export class CodexWriterConflict extends NativeSessionUnavailable {
  constructor(readonly sessionId: string) {
    super(`Codex session ${sessionId} is open in another client.`)
  }
}

export function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

export function json(text: string): Record<string, unknown> | undefined {
  try {
    return record(JSON.parse(text))
  } catch {
    return undefined
  }
}

export function redactDiagnostic(text: string | undefined): string | undefined {
  return redactSecret(text)
}

async function entries(dir: string, recursive = false) {
  return readdir(dir, { withFileTypes: true, recursive }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
}

async function readRows(path: string, visit: (row: Record<string, unknown>) => boolean | void): Promise<void> {
  const decoder = path.endsWith('.zstd')
    ? spawn(executable('zstd'), ['-dc', '--', path], { stdio: ['ignore', 'pipe', 'ignore'] })
    : undefined
  const completion = decoder ? once(decoder, 'close') : undefined
  void completion?.catch(() => {})
  const stream = decoder?.stdout ?? createReadStream(path)
  const reader = createInterface({ input: stream, crlfDelay: Infinity })
  try {
    for await (const line of reader) {
      const row = json(line)
      if (row && visit(row) === false) break
    }
    if (stream.readableEnded && completion && (await completion)[0] !== 0) {
      throw new Error('Cannot read DSH session log')
    }
  } finally {
    reader.close()
    stream.destroy()
    decoder?.kill()
    await completion?.catch(() => {})
  }
}

export async function verifyDirectory(actual: unknown, expected: string): Promise<void> {
  if (typeof actual !== 'string') throw new Error('The session has no recorded working directory')
  const clean = (path: string) => realpath(path).catch(() => path)
  const [left, right] = await Promise.all([clean(actual), clean(expected)])
  if (left !== right) throw new Error(`The session was created in ${actual}, not ${expected}`)
}

export async function verifyAnyDirectory(actuals: readonly string[], expected: string): Promise<void> {
  if (!actuals.length) throw new Error('The session has no recorded working directory')
  const clean = (path: string) => realpath(path).catch(() => path)
  const right = await clean(expected)
  for (const actual of actuals) {
    if ((await clean(actual)) === right) return
  }
  throw new Error(`The session was created in ${actuals[0]}, not ${expected}`)
}

export async function codexSessionPath(profile: ResolvedProfile, id: string, directory: string): Promise<string> {
  for (const type of ['sessions', 'archived_sessions']) {
    const entry = (await entries(join(profile.home, type), true)).find(
      item => item.isFile() && item.name.endsWith(`-${id}.jsonl`),
    )
    if (!entry) continue
    let meta: Record<string, unknown> | undefined
    const fullPath = join(entry.parentPath, entry.name)
    try {
      await readRows(fullPath, row => {
        if (row.type === 'session_meta') {
          meta = record(row.payload)
          return false
        }
      })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    if (meta?.id !== id) throw new Error('Codex session metadata does not match its ID')
    await verifyDirectory(meta.cwd, directory)
    return fullPath
  }
  throw new NativeSessionMissing(`Codex session ${id} was not found in ${profile.home}`)
}

export async function checkCodex(profile: ResolvedProfile, id: string, directory: string): Promise<void> {
  await codexSessionPath(profile, id, directory)
}

export async function claudeTranscriptPath(profile: ResolvedProfile, id: string, directory: string): Promise<string> {
  const folders = await entries(join(profile.home, 'projects'))
  const project = directory.replace(/[^a-zA-Z0-9]/g, '-')
  const ordered = [...folders.filter(row => row.name === project), ...folders.filter(row => row.name !== project)]
  for (const folder of ordered) {
    if (!folder.isDirectory()) continue
    let cwd: unknown
    const candidate = join(folder.parentPath, folder.name, `${id}.jsonl`)
    try {
      await readRows(candidate, row => {
        if (row.sessionId === id && typeof row.cwd === 'string') {
          cwd = row.cwd
          return false
        }
      })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    await verifyDirectory(cwd, directory)
    return candidate
  }
  throw new NativeSessionMissing(`Claude Code session ${id} was not found in ${profile.home}`)
}

export async function checkClaude(profile: ResolvedProfile, id: string, directory: string): Promise<void> {
  await claudeTranscriptPath(profile, id, directory)
}

function dshProject(directory: string): string {
  const path = directory
    .replace(/[/\\:]+/g, '-')
    .split('')
    .map(ch => (/^[A-Za-z0-9._-]$/.test(ch) ? ch : `~${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`))
    .join('')
  return `--${(path.replace(/^-+/, '') || 'root').slice(0, 251)}--`
}

export async function dshHistory(
  profile: ResolvedProfile,
  id: string,
  directory: string,
  busy: boolean,
  preview = true,
): Promise<HistoryView> {
  const canonical = await realpath(directory).catch(() => directory)
  const root = join(profile.home, 'sessions', dshProject(canonical), id)
  const versions = (await entries(root))
    .filter(row => row.isFile())
    .flatMap(row => {
      const match = /^session(?:\.v([1-9]\d*))?\.jsonl(?:\.zstd)?$/.exec(row.name)
      return match ? [{ file: row.name, version: Number(match[1] ?? 0) }] : []
    })
  const selected = versions.sort((a, b) => b.version - a.version)[0]
  if (!selected) throw new NativeSessionMissing(`DSH session ${id} was not found in ${profile.home}`)
  const messages: { role: string; text: string }[] = []
  let header: Record<string, unknown> | undefined
  await readRows(join(root, selected.file), row => {
    if (!header) {
      header = row
      return preview
    }
    const event = record(row.event) ?? row
    const data = record(event.data)
    const message = record(data?.message) ?? data
    const role =
      typeof message?.role === 'string'
        ? message.role
        : typeof event.type === 'string'
          ? event.type.split('/')[0]
          : undefined
    if (role !== 'user' && role !== 'assistant') return
    const content = message?.content ?? message?.text
    const text =
      typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content
              .map(record)
              .filter(block => block?.type === 'text')
              .map(block => String(block?.text ?? ''))
              .join('\n')
          : ''
    if (text) {
      messages.push({ role, text: text.slice(0, 12_000) })
      if (messages.length > 150) messages.shift()
    }
  })
  if (header?.type !== 'session' || header.id !== id) throw new Error('DSH session metadata does not match its ID')
  await verifyDirectory(header.cwd, directory)
  return { running: busy, messages }
}

export interface AntigravitySessionInfo {
  id: string
  title: string
  directories: string[]
  status: string
  appDataDir: string
  localFileExists: boolean
}

function parseWorkspaceUris(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return []
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.flatMap(item => {
      if (typeof item !== 'string' || !item.trim()) return []
      if (item.startsWith('file://')) {
        try {
          return [fileURLToPath(item)]
        } catch {
          return []
        }
      }
      return item.startsWith('/') ? [item] : []
    })
  } catch {
    return []
  }
}

export function antigravitySessionInfo(home: string, id: string): AntigravitySessionInfo | undefined {
  const dbPath = join(home, 'conversation_summaries.db')
  const localFileExists =
    existsSync(join(home, 'conversations', `${id}.db`)) ||
    existsSync(join(home, 'conversations', `${id}.pb`)) ||
    existsSync(join(home, 'brain', id))
  if (!existsSync(dbPath)) return undefined
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    const row = db
      .prepare('SELECT title, workspace_uris, status, app_data_dir FROM conversation_summaries WHERE conversation_id = ?')
      .get(id) as { title?: unknown; workspace_uris?: unknown; status?: unknown; app_data_dir?: unknown } | undefined
    if (!row) return undefined
    const appDataDir = typeof row.app_data_dir === 'string' ? row.app_data_dir : ''
    const expectedDir = basename(home)
    if (!localFileExists && appDataDir && appDataDir !== expectedDir) return undefined
    return {
      id,
      title: typeof row.title === 'string' ? row.title.trim() : '',
      directories: parseWorkspaceUris(row.workspace_uris),
      status: typeof row.status === 'string' ? row.status : '',
      appDataDir,
      localFileExists,
    }
  } catch {
    return undefined
  } finally {
    db?.close()
  }
}

export interface DetectedNativeSessionMeta {
  directory?: string
  title?: string
}

export async function detectNativeSessionMeta(
  profile: ResolvedProfile,
  id: string,
): Promise<DetectedNativeSessionMeta | undefined> {
  if (profile.provider === 'antigravity') {
    const info = antigravitySessionInfo(profile.home, id)
    if (!info) return undefined
    return {
      ...(info.directories[0] ? { directory: info.directories[0] } : {}),
      ...(info.title ? { title: info.title } : {}),
    }
  }

  if (profile.provider === 'codex') {
    for (const type of ['sessions', 'archived_sessions']) {
      const entry = (await entries(join(profile.home, type), true)).find(
        item => item.isFile() && item.name.endsWith(`-${id}.jsonl`),
      )
      if (!entry) continue
      let cwd: string | undefined
      const fullPath = join(entry.parentPath, entry.name)
      try {
        await readRows(fullPath, row => {
          if (row.type === 'session_meta') {
            const payload = record(row.payload)
            if (payload?.id === id && typeof payload.cwd === 'string' && payload.cwd.startsWith('/')) {
              cwd = payload.cwd
            }
            return false
          }
        })
      } catch {
        continue
      }
      if (cwd) return { directory: cwd }
    }
    return undefined
  }

  if (profile.provider === 'claude') {
    const folders = await entries(join(profile.home, 'projects'))
    for (const folder of folders) {
      if (!folder.isDirectory()) continue
      const candidate = join(folder.parentPath, folder.name, `${id}.jsonl`)
      let cwd: string | undefined
      try {
        await readRows(candidate, row => {
          if (row.sessionId === id && typeof row.cwd === 'string' && row.cwd.startsWith('/')) {
            cwd = row.cwd
            return false
          }
        })
      } catch {
        continue
      }
      if (cwd) return { directory: cwd }
    }
    return undefined
  }

  if (profile.provider === 'dsh') {
    const projects = await entries(join(profile.home, 'sessions'))
    for (const projectDir of projects) {
      if (!projectDir.isDirectory()) continue
      const root = join(projectDir.parentPath, projectDir.name, id)
      const versions = (await entries(root))
        .filter(row => row.isFile())
        .flatMap(row => {
          const match = /^session(?:\.v([1-9]\d*))?\.jsonl(?:\.zstd)?$/.exec(row.name)
          return match ? [{ file: row.name, version: Number(match[1] ?? 0) }] : []
        })
      const selected = versions.sort((a, b) => b.version - a.version)[0]
      if (!selected) continue
      let cwd: string | undefined
      try {
        await readRows(join(root, selected.file), row => {
          if (row.type === 'session' && row.id === id && typeof row.cwd === 'string' && row.cwd.startsWith('/')) {
            cwd = row.cwd
          }
          return false
        })
      } catch {
        continue
      }
      if (cwd) return { directory: cwd }
    }
    return undefined
  }

  return undefined
}

export function antigravityTranscriptPath(home: string, id: string): string {
  return join(home, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl')
}

export function antigravityFullTranscriptPath(home: string, id: string): string {
  return join(home, 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl')
}

/**
 * Counts compaction events recorded in a native session's local transcript (best-effort, never throws).
 * Used to detect when an underlying long-running session was compacted so go-bots can automatically
 * re-inject Bot rules, SOUL.md, and MEMORY.md on the next turn.
 */
export async function detectNativeCompactionCount(
  profile: ResolvedProfile,
  id: string,
  directory: string,
): Promise<number> {
  if (!id) return 0
  try {
    if (profile.provider === 'antigravity') {
      const candidates = [
        antigravityTranscriptPath(profile.home, id),
        antigravityTranscriptPath(join(dirname(profile.home), 'antigravity-cli'), id),
      ]
      const target = candidates.find(path => existsSync(path))
      if (!target) return 0
      const raw = await readFile(target, 'utf8')
      let count = 0
      for (const line of raw.split('\n')) {
        if (!line.includes('"CHECKPOINT"')) continue
        const row = json(line)
        if (row?.type === 'CHECKPOINT') count++
      }
      return count
    }

    if (profile.provider === 'claude') {
      const filePath = await claudeTranscriptPath(profile, id, directory).catch(() => undefined)
      if (!filePath || !existsSync(filePath)) return 0
      const raw = await readFile(filePath, 'utf8')
      let boundaryCount = 0
      let summaryCount = 0
      for (const line of raw.split('\n')) {
        if (!line.includes('compact_boundary') && !line.includes('isCompactSummary')) continue
        const row = json(line)
        if (!row) continue
        if (row.type === 'system' && row.subtype === 'compact_boundary') boundaryCount++
        else if (row.isCompactSummary === true) summaryCount++
      }
      return boundaryCount > 0 ? boundaryCount : summaryCount
    }

    if (profile.provider === 'codex') {
      const filePath = await codexSessionPath(profile, id, directory).catch(() => undefined)
      if (!filePath || !existsSync(filePath)) return 0
      const raw = await readFile(filePath, 'utf8')
      let count = 0
      for (const line of raw.split('\n')) {
        if (!line.includes('compact')) continue
        const row = json(line)
        if (!row) continue
        const payload = record(row.payload)
        if (row.type === 'compacted' || (row.type === 'event_msg' && payload?.type === 'context_compacted')) {
          count++
        }
      }
      return count
    }
  } catch {
    return 0
  }
  return 0
}

const shellQuote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`

export function claudeResumeCommand(profile: ResolvedProfile, id: string, directory: string): string {
  const program = executable(profile.command)
  return `cd -- ${shellQuote(directory)} && CLAUDE_CONFIG_DIR=${shellQuote(profile.home)} ${shellQuote(program)} --resume ${shellQuote(id)}`
}

export function antigravityResumeCommand(profile: ResolvedProfile, id: string, directory: string): string {
  const program = executable(profile.command)
  return `cd -- ${shellQuote(directory)} && ${shellQuote(program)} --conversation ${shellQuote(id)}`
}

export async function deleteCodexNativeSession(
  profile: ResolvedProfile,
  id: string,
  directory: string,
): Promise<NativeDeleteResult> {
  try {
    const path = await codexSessionPath(profile, id, directory)
    await rm(path, { force: true })
    return { deletedPaths: [path] }
  } catch (error) {
    if (error instanceof NativeSessionMissing) {
      return { deletedPaths: [], warning: '本机 Codex 会话文件已不存在' }
    }
    throw error
  }
}

export async function deleteClaudeNativeSession(
  profile: ResolvedProfile,
  id: string,
  directory: string,
): Promise<NativeDeleteResult> {
  try {
    const jsonlPath = await claudeTranscriptPath(profile, id, directory)
    const deletedPaths: string[] = []
    await rm(jsonlPath, { force: true })
    deletedPaths.push(jsonlPath)
    const siblingDir = join(dirname(jsonlPath), id)
    if (existsSync(siblingDir)) {
      await rm(siblingDir, { recursive: true, force: true })
      deletedPaths.push(siblingDir)
    }
    return { deletedPaths }
  } catch (error) {
    if (error instanceof NativeSessionMissing) {
      return { deletedPaths: [], warning: '本机 Claude Code 会话文件已不存在' }
    }
    throw error
  }
}

export async function deleteDshNativeSession(
  profile: ResolvedProfile,
  id: string,
  directory: string,
): Promise<NativeDeleteResult> {
  const canonical = await realpath(directory).catch(() => directory)
  const root = join(profile.home, 'sessions', dshProject(canonical), id)
  if (!existsSync(root)) {
    return { deletedPaths: [], warning: '本机 DSH 会话目录已不存在' }
  }
  await rm(root, { recursive: true, force: true })
  return { deletedPaths: [root] }
}

export interface AntigravityProjectInfo {
  id: string
  label: string
  workspaceDir: string
  conversationCount: number
}

export function listAntigravityProjects(home: string): AntigravityProjectInfo[] {
  const dbPath = join(home, 'conversation_summaries.db')
  if (!existsSync(dbPath)) return []
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    const rows = db
      .prepare(
        `SELECT project_id, workspace_uris, COUNT(*) as cnt
         FROM conversation_summaries
         WHERE project_id != '' AND project_id != 'default-cli-project'
         GROUP BY project_id
         ORDER BY cnt DESC`,
      )
      .all() as Array<{ project_id?: unknown; workspace_uris?: unknown; cnt?: unknown }>

    const projects: AntigravityProjectInfo[] = []
    for (const row of rows) {
      const id = typeof row.project_id === 'string' ? row.project_id.trim() : ''
      if (!id) continue
      const dirs = parseWorkspaceUris(row.workspace_uris)
      const primaryDir = dirs[0] ?? ''
      const name = primaryDir ? basename(primaryDir) : id
      projects.push({
        id,
        label: primaryDir ? `${name} (${primaryDir})` : id,
        workspaceDir: primaryDir,
        conversationCount: Number(row.cnt ?? 0),
      })
    }
    return projects
  } catch {
    return []
  } finally {
    db?.close()
  }
}

export function findAntigravityProjectForDirectory(home: string, directory: string): string | undefined {
  const projects = listAntigravityProjects(home)
  for (const project of projects) {
    if (project.workspaceDir && sameDirectory(project.workspaceDir, directory)) {
      return project.id
    }
  }
  return undefined
}

export async function deleteAntigravityNativeSession(
  profile: ResolvedProfile,
  id: string,
): Promise<NativeDeleteResult> {
  const defaultHome = join(homedir(), '.gemini', 'antigravity')
  // Prefer official `agy conversations clean -y <id>` when targeting the default Antigravity home so the running client updates live.
  if (sameDirectory(profile.home, defaultHome)) {
    try {
      const program = executable(profile.command)
      const { stdout } = await execFileAsync(program, ['conversations', 'clean', '-y', id], {
        timeout: 10_000,
      })
      if (/Deleted\s+1\s+conversation/i.test(stdout)) {
        return { deletedPaths: [`antigravity:${id}`] }
      }
    } catch {
      // Fall through to direct file cleanup.
    }
  }

  const candidates = [
    join(profile.home, 'conversations', `${id}.pb`),
    join(profile.home, 'conversations', `${id}.db`),
    join(profile.home, 'brain', id),
  ]
  const deletedPaths: string[] = []
  for (const target of candidates) {
    if (!existsSync(target)) continue
    await rm(target, { recursive: true, force: true })
    deletedPaths.push(target)
  }

  // Best-effort cleanup of summary row so Antigravity conversation list stays clean.
  const dbPath = join(profile.home, 'conversation_summaries.db')
  if (existsSync(dbPath)) {
    let db: DatabaseSync | undefined
    try {
      db = new DatabaseSync(dbPath)
      db.prepare('DELETE FROM conversation_summaries WHERE conversation_id = ?').run(id)
    } catch {
      // Ignore if DB is locked by Antigravity App; files themselves are already removed.
    } finally {
      db?.close()
    }
  }

  if (deletedPaths.length === 0) {
    return { deletedPaths: [], warning: '未找到对应的本机 Antigravity 会话文件' }
  }
  return { deletedPaths }
}
