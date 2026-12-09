import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, rmSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { createInterface, type Interface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { executable, GIT_LOCATION, sameDirectory } from '../infra/executable.ts'
import type { HarnessModelCatalog, PermissionMode } from '../shared/types.ts'
import {
  NativeSessionMissing,
  ProcessNotStarted,
  SessionBusyError,
  type ModelSelection,
  type ResolvedProfile,
  type TurnRequest,
} from './types.ts'
import {
  antigravitySessionInfo,
  findAntigravityProjectForDirectory,
  json,
  record,
  redactDiagnostic,
} from './native-sessions.ts'

const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'] as const
const ANTIGRAVITY_NESTED_ENV = [
  'ANTIGRAVITY_LS_ADDRESS',
  'ANTIGRAVITY_CSRF_TOKEN',
  'ANTIGRAVITY_CONVERSATION_ID',
  'ANTIGRAVITY_PROJECT_ID',
] as const
const DEFAULT_POOL_IDLE_MS = 5 * 60_000
const MAX_IDLE_PER_KEY = 2

export class AntigravityAcpError extends Error {
  readonly code?: number
  constructor(message: string, code?: number) {
    super(message)
    this.code = code
  }
}

class AntigravityTrajectoryNotLoadedError extends Error {}

export interface AntigravityAcpClient {
  readonly capabilities: Record<string, unknown> | undefined
  request(method: string, params: Record<string, unknown>): Promise<Record<string, unknown> | undefined>
}

export interface AntigravityAcpOptions {
  autoApprovePermissions?: boolean
  notify?: (event: Record<string, unknown>) => void
  poolKey?: string
  ephemeral?: boolean
}

interface PooledAcpConn {
  readonly child: ChildProcessWithoutNullStreams
  readonly reader: Interface
  readonly lines: AsyncIterator<string>
  readonly closed: Promise<void>
  readonly ephemeralRoot?: string
  capabilities: Record<string, unknown> | undefined
  sequence: number
  stderr: string
  dead: boolean
  started: boolean
  spawnError: unknown
  idleTimer?: ReturnType<typeof setTimeout>
  poolKey?: string
  destroy(graceMs?: number): Promise<void>
  killNow(): void
}

const idlePool = new Map<string, PooledAcpConn[]>()
const allLiveConns = new Set<PooledAcpConn>()
let exitHookRegistered = false

function poolIdleMs(): number {
  const raw = Number(process.env.GO_BOTS_ACP_IDLE_MS)
  return Number.isFinite(raw) && raw >= 0 ? Math.trunc(raw) : DEFAULT_POOL_IDLE_MS
}

function registerExitHook(): void {
  if (exitHookRegistered) return
  exitHookRegistered = true
  process.once('exit', () => {
    for (const conn of allLiveConns) {
      conn.killNow()
      if (conn.ephemeralRoot) {
        try {
          rmSync(conn.ephemeralRoot, { recursive: true, force: true })
        } catch {}
      }
    }
    idlePool.clear()
    allLiveConns.clear()
  })
}

function evictFromPool(conn: PooledAcpConn): void {
  if (conn.idleTimer) {
    clearTimeout(conn.idleTimer)
    conn.idleTimer = undefined
  }
  if (!conn.poolKey) return
  const list = idlePool.get(conn.poolKey)
  if (!list) return
  const idx = list.indexOf(conn)
  if (idx >= 0) list.splice(idx, 1)
  if (list.length === 0) idlePool.delete(conn.poolKey)
}

function checkoutPool(poolKey: string | undefined): PooledAcpConn | undefined {
  if (!poolKey) return undefined
  const list = idlePool.get(poolKey)
  if (!list) return undefined
  while (list.length > 0) {
    const conn = list.pop()!
    if (conn.idleTimer) {
      clearTimeout(conn.idleTimer)
      conn.idleTimer = undefined
    }
    if (!conn.dead && conn.child.exitCode === null && conn.child.signalCode === null && !conn.child.killed) {
      if (list.length === 0) idlePool.delete(poolKey)
      return conn
    }
    void conn.destroy(0)
  }
  idlePool.delete(poolKey)
  return undefined
}

function returnToPool(poolKey: string, conn: PooledAcpConn): void {
  const ttl = poolIdleMs()
  if (ttl <= 0 || conn.dead || conn.child.exitCode !== null || conn.child.signalCode !== null || conn.child.killed) {
    void conn.destroy(300)
    return
  }
  conn.poolKey = poolKey
  const list = idlePool.get(poolKey) ?? []
  while (list.length >= MAX_IDLE_PER_KEY) {
    const evicted = list.shift()!
    if (evicted.idleTimer) clearTimeout(evicted.idleTimer)
    void evicted.destroy(300)
  }
  conn.idleTimer = setTimeout(() => {
    evictFromPool(conn)
    void conn.destroy(1500)
  }, ttl)
  conn.idleTimer.unref?.()
  list.push(conn)
  idlePool.set(poolKey, list)
}

export async function closeAntigravityPools(): Promise<void> {
  const conns: PooledAcpConn[] = []
  for (const list of idlePool.values()) conns.push(...list)
  idlePool.clear()
  await Promise.allSettled(
    conns.map(conn => {
      if (conn.idleTimer) clearTimeout(conn.idleTimer)
      return conn.destroy(300)
    }),
  )
}

export function antigravityDataFlags(home: string): string[] {
  const appDataDir = basename(home)
  const geminiDir = dirname(home)
  if (!appDataDir || appDataDir === '/' || appDataDir === '.') return []
  return ['--gemini-dir', geminiDir, '--app-data-dir', appDataDir]
}

export function antigravityEnv(home: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...Object.fromEntries(GIT_LOCATION.map(name => [name, undefined])),
    ...Object.fromEntries(ANTIGRAVITY_NESTED_ENV.map(name => [name, undefined])),
    ANTIGRAVITY_HOME: home,
  }
}

function permissionOutcome(params: Record<string, unknown> | undefined, autoApprove: boolean): Record<string, unknown> {
  const rawOptions = Array.isArray(params?.options)
    ? params.options.map(record).filter((item): item is Record<string, unknown> => !!item)
    : []
  if (autoApprove) {
    const preferred =
      rawOptions.find(opt => opt.kind === 'allow_always') ??
      rawOptions.find(opt => opt.kind === 'allow_once') ??
      rawOptions.find(opt => typeof opt.kind === 'string' && opt.kind.startsWith('allow')) ??
      rawOptions.find(opt => typeof opt.optionId === 'string' && /allow/i.test(opt.optionId))
    if (typeof preferred?.optionId === 'string') return { outcome: { outcome: 'selected', optionId: preferred.optionId } }
    return { outcome: { outcome: 'cancelled' } }
  }
  const reject =
    rawOptions.find(opt => opt.kind === 'reject_once') ??
    rawOptions.find(opt => opt.kind === 'reject_always') ??
    rawOptions.find(opt => typeof opt.kind === 'string' && opt.kind.startsWith('reject'))
  if (typeof reject?.optionId === 'string') return { outcome: { outcome: 'selected', optionId: reject.optionId } }
  return { outcome: { outcome: 'cancelled' } }
}

function spawnAcpConn(
  program: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
  ephemeralRoot?: string,
): PooledAcpConn {
  registerExitHook()
  const child = spawn(program, ['acp', ...args], { cwd, detached: true, env, stdio: ['pipe', 'pipe', 'pipe'] })
  const reader = createInterface({ input: child.stdout, crlfDelay: Infinity })
  const lines = reader[Symbol.asyncIterator]()
  let destroying: Promise<void> | undefined

  const killNow = () => {
    if (child.pid === undefined) return
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {
      try {
        child.kill('SIGKILL')
      } catch {}
    }
  }

  let resolveClosed!: () => void
  const closed = new Promise<void>(resolve => {
    resolveClosed = resolve
  })

  const conn: PooledAcpConn = {
    child,
    reader,
    lines,
    closed,
    ephemeralRoot,
    capabilities: undefined,
    sequence: 0,
    stderr: '',
    dead: false,
    started: false,
    spawnError: undefined,
    killNow,
    destroy(graceMs = 300) {
      return (destroying ??= (async () => {
        conn.dead = true
        evictFromPool(conn)
        allLiveConns.delete(conn)
        reader.close()
        child.stdin.end()
        if (graceMs <= 0 || !(await Promise.race([closed.then(() => true), delay(graceMs, false)]))) killNow()
        await Promise.race([closed, delay(1000)])
        if (ephemeralRoot) await rm(ephemeralRoot, { recursive: true, force: true }).catch(() => {})
      })())
    },
  }

  allLiveConns.add(conn)
  child.stdin.on('error', () => {})
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    conn.stderr = (conn.stderr + chunk).slice(-4096)
  })
  child.once('error', error => {
    conn.spawnError = error
    conn.dead = true
    evictFromPool(conn)
    allLiveConns.delete(conn)
    resolveClosed()
  })
  child.once('close', () => {
    conn.dead = true
    evictFromPool(conn)
    allLiveConns.delete(conn)
    resolveClosed()
  })

  return conn
}

function bindAcpSession(conn: PooledAcpConn, signal: AbortSignal, options: AntigravityAcpOptions): AntigravityAcpClient {
  const send = (value: unknown) => {
    conn.child.stdin.write(JSON.stringify(value) + '\n')
  }

  const failure = (message?: unknown, code?: number) => {
    signal.throwIfAborted()
    if (conn.spawnError && !conn.started) return new ProcessNotStarted('Antigravity could not start', { cause: conn.spawnError })
    const errLines = conn.stderr.trim().split(/\r?\n/).filter(Boolean)
    const detail = redactDiagnostic(
      (typeof message === 'string' ? message : undefined) ||
        errLines.findLast(line => /^error:/i.test(line)) ||
        errLines.at(-1),
    )
    return new AntigravityAcpError(detail || 'Antigravity ACP server closed the connection', code)
  }

  async function readMessage(): Promise<Record<string, unknown>> {
    for (;;) {
      const next = await conn.lines.next()
      if (next.done) throw failure()
      const event = json(next.value)
      if (!event) continue
      if (typeof event.method === 'string' && event.id !== undefined) {
        if (event.method === 'session/request_permission') {
          send({
            jsonrpc: '2.0',
            id: event.id,
            result: permissionOutcome(record(event.params), !!options.autoApprovePermissions),
          })
        } else {
          send({ jsonrpc: '2.0', id: event.id, error: { code: -32601, message: 'Interactive requests are unavailable in go-bots' } })
        }
        continue
      }
      if (typeof event.method === 'string') options.notify?.(event)
      return event
    }
  }

  async function request(method: string, params: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
    const id = ++conn.sequence
    send({ jsonrpc: '2.0', id, method, params })
    for (;;) {
      const event = await readMessage()
      if (event.id !== id) continue
      const err = record(event.error)
      if (err) {
        const data = record(err.data)
        const text = [err.message, data?.details, data?.message].find(v => typeof v === 'string' && v.trim())
        throw failure(text, typeof err.code === 'number' ? err.code : undefined)
      }
      return record(event.result)
    }
  }

  return {
    get capabilities() {
      return conn.capabilities
    },
    request,
  }
}

export async function withAntigravityAcp<T>(
  program: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
  signal: AbortSignal,
  run: (client: AntigravityAcpClient) => Promise<T>,
  options: AntigravityAcpOptions = {},
): Promise<T> {
  signal.throwIfAborted()
  const poolKey = options.poolKey
  const reused = checkoutPool(poolKey)
  let conn: PooledAcpConn
  if (reused) {
    conn = reused
  } else {
    const ephemeralRoot = options.ephemeral ? await mkdtemp(join(tmpdir(), 'gobots-agy-ephemeral-')) : undefined
    const spawnArgs = ephemeralRoot ? ['--gemini-dir', ephemeralRoot, '--app-data-dir', 'ephemeral', ...args] : args
    conn = spawnAcpConn(program, spawnArgs, env, cwd, ephemeralRoot)
  }

  const onAbort = () => {
    conn.dead = true
    conn.killNow()
  }
  signal.addEventListener('abort', onAbort, { once: true })
  if (signal.aborted) onAbort()

  let clean = false
  try {
    const client = bindAcpSession(conn, signal, options)
    if (!conn.started) {
      const init = await client.request('initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'go-bots', version: '0.1.0' },
        clientCapabilities: {},
      })
      conn.capabilities = record(init?.agentCapabilities)
      conn.started = true
    }
    const result = await run(client)
    clean = true
    return result
  } finally {
    signal.removeEventListener('abort', onAbort)
    if (clean && poolKey && !signal.aborted && !conn.dead) {
      returnToPool(poolKey, conn)
    } else {
      await conn.destroy(signal.aborted ? 300 : 1500)
    }
  }
}

export async function checkAntigravity(profile: ResolvedProfile, id: string, directory: string): Promise<void> {
  // 1. Fast path: indexed in conversation_summaries.db for this profile home
  //    (covers newly created `agy --output-format stream-json` sessions whose .pb / brain dir is flushed lazily).
  const local = antigravitySessionInfo(profile.home, id)
  if (local) return

  // 2. Local file path: conversation file or brain directory already on disk even before DB summary flush.
  if (
    existsSync(join(profile.home, 'conversations', `${id}.db`)) ||
    existsSync(join(profile.home, 'conversations', `${id}.pb`)) ||
    existsSync(join(profile.home, 'brain', id))
  ) {
    return
  }

  // 3. Fallback: ask ACP session/list for live sessions not yet in local summaries DB.
  const program = executable(profile.command)
  const env = antigravityEnv(profile.home)
  const flags = antigravityDataFlags(profile.home)
  const poolKey = JSON.stringify(['acp', program, ...flags])
  const listed = await withAntigravityAcp(
    program,
    flags,
    env,
    directory,
    AbortSignal.timeout(12_000),
    async client => {
      const result = await client.request('session/list', {})
      return Array.isArray(result?.sessions)
        ? result.sessions.map(record).filter((row): row is Record<string, unknown> => !!row)
        : []
    },
    { poolKey },
  )
  const found = listed.find(row => row.sessionId === id)
  if (!found) {
    throw new NativeSessionMissing(`Antigravity session ${id} was not found in ${profile.home}`)
  }
}

export function extractAntigravityModels(result: Record<string, unknown> | undefined): HarnessModelCatalog {
  const configOptions = Array.isArray(result?.configOptions)
    ? result.configOptions.map(record).filter((row): row is Record<string, unknown> => !!row)
    : []
  const modelOption = configOptions.find(opt => opt.category === 'model' || opt.id === 'model')
  const effortOption = configOptions.find(opt => opt.category === 'thought_level' || opt.id === 'thought_level')
  const modelsBlock = record(result?.models)
  const availableModels = Array.isArray(modelsBlock?.availableModels)
    ? modelsBlock.availableModels.map(record).filter((row): row is Record<string, unknown> => !!row)
    : []
  const availableIds = new Set(
    availableModels.map(item => (typeof item.modelId === 'string' ? item.modelId : '')).filter(Boolean),
  )

  const knownEfforts = Array.isArray(effortOption?.options)
    ? effortOption.options
        .map(record)
        .map(item => (typeof item?.value === 'string' ? item.value : ''))
        .filter(Boolean)
    : []

  const optionItems = Array.isArray(modelOption?.options)
    ? modelOption.options.map(record).filter((row): row is Record<string, unknown> => !!row)
    : []

  if (optionItems.length > 0) {
    const models = optionItems.flatMap(item => {
      const id = typeof item.value === 'string' ? item.value.trim() : ''
      if (!id) return []
      const label = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : id
      let efforts: string[] = []
      if (availableIds.size > 0) {
        const prefix = `${id}-`
        const matched = [...availableIds]
          .filter(slug => slug.startsWith(prefix))
          .map(slug => slug.slice(prefix.length))
          .filter(Boolean)
        if (matched.length > 0) {
          efforts = matched.sort((a, b) => {
            const left = EFFORT_ORDER.indexOf(a as (typeof EFFORT_ORDER)[number])
            const right = EFFORT_ORDER.indexOf(b as (typeof EFFORT_ORDER)[number])
            if (left >= 0 && right >= 0) return left - right
            if (left >= 0) return -1
            if (right >= 0) return 1
            return a.localeCompare(b)
          })
        } else if (!availableIds.has(id) && knownEfforts.length > 0) {
          efforts = [...knownEfforts]
        }
      } else if (knownEfforts.length > 0) {
        efforts = [...knownEfforts]
      }
      return [{ id, label, efforts }]
    })
    const defaultModel =
      typeof modelOption?.currentValue === 'string' && modelOption.currentValue.trim()
        ? modelOption.currentValue.trim()
        : undefined
    return { models, ...(defaultModel ? { defaultModel } : {}) }
  }

  const models = availableModels.flatMap(item => {
    const id = typeof item.modelId === 'string' ? item.modelId.trim() : ''
    if (!id) return []
    const label = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : id
    return [{ id, label, efforts: [] as string[] }]
  })
  const defaultModel =
    typeof modelsBlock?.currentModelId === 'string' && modelsBlock.currentModelId.trim()
      ? modelsBlock.currentModelId.trim()
      : undefined
  return { models, ...(defaultModel ? { defaultModel } : {}) }
}

function resolveModelSelection(
  sessionResult: Record<string, unknown> | undefined,
  selection: ModelSelection,
): { model?: string; effort?: string } {
  const catalog = extractAntigravityModels(sessionResult)
  const rawModel = selection.model?.trim()
  let targetModel = rawModel
  let targetEffort = selection.reasoningEffort?.trim()

  if (rawModel && !catalog.models.some(item => item.id === rawModel)) {
    for (const candidate of catalog.models) {
      for (const effort of candidate.efforts) {
        if (rawModel === `${candidate.id}-${effort}`) {
          targetModel = candidate.id
          targetEffort ??= effort
          break
        }
      }
      if (targetModel !== rawModel) break
    }
  }
  return { ...(targetModel ? { model: targetModel } : {}), ...(targetEffort ? { effort: targetEffort } : {}) }
}

async function applySessionConfig(
  client: AntigravityAcpClient,
  sessionId: string,
  sessionResult: Record<string, unknown> | undefined,
  permissionMode: PermissionMode,
  model?: ModelSelection,
): Promise<void> {
  const configOptions = Array.isArray(sessionResult?.configOptions)
    ? sessionResult.configOptions.map(record).filter((row): row is Record<string, unknown> => !!row)
    : []

  if (permissionMode === 'read-only') {
    const modeOption = configOptions.find(opt => opt.category === 'mode' || opt.id === 'mode')
    const modeId = typeof modeOption?.id === 'string' ? modeOption.id : 'mode'
    const modeValues = Array.isArray(modeOption?.options)
      ? modeOption.options.map(record).map(item => item?.value).filter((v): v is string => typeof v === 'string')
      : []
    if (modeValues.includes('plan') && modeOption?.currentValue !== 'plan') {
      await client.request('session/set_config_option', { sessionId, configId: modeId, value: 'plan' })
    }
  }

  if (!model?.model && !model?.reasoningEffort) return
  const resolved = resolveModelSelection(sessionResult, model)
  const modelOption = configOptions.find(opt => opt.category === 'model' || opt.id === 'model')
  const modelConfigId = typeof modelOption?.id === 'string' ? modelOption.id : 'model'
  const effortOption = configOptions.find(opt => opt.category === 'thought_level' || opt.id === 'thought_level')
  const effortConfigId = typeof effortOption?.id === 'string' ? effortOption.id : 'thought_level'

  if (resolved.model && modelOption?.currentValue !== resolved.model) {
    await client.request('session/set_config_option', { sessionId, configId: modelConfigId, value: resolved.model })
  }
  if (resolved.effort && effortOption?.currentValue !== resolved.effort) {
    await client.request('session/set_config_option', { sessionId, configId: effortConfigId, value: resolved.effort })
  }
}

export class AssistantSegmentCollector {
  private readonly segments: string[] = []
  private current: string[] = []

  append(text: string): void {
    if (!text) return
    this.current.push(text)
  }

  /** Marks a boundary between assistant messages (e.g. tool call or new thought step). */
  boundary(): void {
    const flushed = this.current.join('').trim()
    this.current = []
    if (flushed) this.segments.push(flushed)
  }

  /** Returns the last non-empty assistant message segment so intermediate progress narration is excluded. */
  finalText(): string {
    this.boundary()
    return this.segments.at(-1) ?? ''
  }

  segmentCount(): number {
    const hasCurrent = this.current.join('').trim().length > 0
    return this.segments.length + (hasCurrent ? 1 : 0)
  }
}

async function runAntigravityCliPrint(turn: TurnRequest): Promise<string> {
  const program = executable(turn.profile.command)
  const env = antigravityEnv(turn.profile.home)

  const permissionFlags =
    turn.permissionMode === 'full-access'
      ? ['--dangerously-skip-permissions']
      : turn.permissionMode === 'workspace-write'
        ? ['--mode', 'accept-edits']
        : ['--mode', 'plan']

  const projectTarget =
    !turn.sessionId
      ? (turn.project?.trim() || findAntigravityProjectForDirectory(turn.profile.home, turn.directory))
      : undefined

  const fullPrompt =
    !turn.sessionId && turn.instructions
      ? `${turn.instructions}\n\n---\n\n${turn.prompt}`
      : turn.prompt

  const args = [
    '--output-format',
    'stream-json',
    ...permissionFlags,
    ...(turn.sessionId ? ['--resume', turn.sessionId] : []),
    ...(projectTarget ? ['--project', projectTarget] : []),
    ...(turn.model?.model ? ['--model', turn.model.model] : []),
    ...(turn.model?.reasoningEffort ? ['--effort', turn.model.reasoningEffort] : []),
    `--print=${fullPrompt}`,
  ]

  const child = spawn(program, args, {
    cwd: turn.directory,
    detached: true,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  const kill = (sig: NodeJS.Signals) => {
    if (child.pid === undefined) return
    try {
      process.kill(-child.pid, sig)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    }
  }
  let force: ReturnType<typeof setTimeout> | undefined
  const stop = () => {
    kill('SIGTERM')
    force ??= setTimeout(() => kill('SIGKILL'), 2000)
  }
  const closed = once(child, 'close').catch((error: unknown) => {
    throw new ProcessNotStarted('Antigravity could not start', { cause: error })
  })
  turn.signal.addEventListener('abort', stop, { once: true })
  if (turn.signal.aborted) stop()

  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-4096)
  })

  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  let sawSession = false
  let resultStatus: string | undefined
  let resultText: string | undefined
  let resultError: string | undefined
  const collector = new AssistantSegmentCollector()
  let lastResponseStepIndex: number | undefined

  const consume = async () => {
    for await (const line of lines) {
      const row = json(line)
      if (!row) continue
      const cid =
        (typeof row.conversation_id === 'string' && row.conversation_id) ||
        (typeof record(row.result)?.conversation_id === 'string' && String(record(row.result)?.conversation_id)) ||
        (typeof record(row.step_update)?.conversation_id === 'string' && String(record(row.step_update)?.conversation_id))
      if (cid && !sawSession) {
        sawSession = true
        turn.onSession(cid)
      }
      if (row.event === 'step_update') {
        const update = record(row.step_update)
        const stepIdx = typeof update?.step_index === 'number' ? update.step_index : undefined
        if (update?.step_type === 'agent_response' && typeof update.text_delta === 'string') {
          if (lastResponseStepIndex !== undefined && stepIdx !== undefined && stepIdx !== lastResponseStepIndex) {
            collector.boundary()
          }
          lastResponseStepIndex = stepIdx
          collector.append(update.text_delta)
        } else if (typeof update?.step_type === 'string' && update.step_type !== 'agent_response') {
          collector.boundary()
          lastResponseStepIndex = undefined
        }
      } else if (row.event === 'result') {
        const res = record(row.result)
        if (typeof res?.status === 'string') resultStatus = res.status
        if (typeof res?.response === 'string') resultText = res.response
        if (typeof res?.error === 'string' && res.error) resultError = res.error
      }
    }
  }

  try {
    const [[exitCode]] = await Promise.all([closed, consume()])
    if (turn.signal.aborted) throw new Error('Antigravity turn was stopped or timed out')
    if (exitCode !== 0 || (resultStatus && resultStatus !== 'SUCCESS')) {
      const errLines = stderr.trim().split(/\r?\n/).filter(Boolean)
      const detail = redactDiagnostic(resultError || errLines.findLast(l => /^error:/i.test(l)) || errLines.at(-1))
      if (detail && /authentication required|unauthenticated|sign in|login required/i.test(detail)) {
        throw new Error('Antigravity needs a signed-in local account (sign in via Antigravity or `agy`)')
      }
      if (detail && /already running|currently running|session.*busy/i.test(detail) && turn.sessionId) {
        throw new SessionBusyError(`Antigravity session ${turn.sessionId} is currently running`)
      }
      if (detail && /trajectory not found|not_found/i.test(detail) && turn.sessionId) {
        throw new AntigravityTrajectoryNotLoadedError(detail)
      }
      throw new Error(`Antigravity execution failed${detail ? `: ${detail}` : ''}`)
    }
    const finalSegment = collector.finalText()
    if (finalSegment && collector.segmentCount() > 1) {
      return finalSegment
    }
    return (resultText ?? finalSegment).trim()
  } finally {
    lines.close()
    turn.signal.removeEventListener('abort', stop)
    clearTimeout(force)
    kill('SIGKILL')
    await closed.catch(() => {})
  }
}

export function isDesktopOnlyAntigravitySession(
  sessionId: string,
  geminiDir = join(homedir(), '.gemini'),
): boolean {
  const desktopHome = join(geminiDir, 'antigravity')
  const cliHome = join(geminiDir, 'antigravity-cli')
  const inCliStore =
    existsSync(join(cliHome, 'conversations', `${sessionId}.db`)) ||
    existsSync(join(cliHome, 'conversations', `${sessionId}.pb`)) ||
    existsSync(join(cliHome, 'brain', sessionId))
  if (inCliStore) return false
  return (
    existsSync(join(desktopHome, 'conversations', `${sessionId}.db`)) ||
    existsSync(join(desktopHome, 'conversations', `${sessionId}.pb`))
  )
}

export async function runAntigravityTurn(turn: TurnRequest): Promise<string> {
  if (turn.sessionId) {
    const info = antigravitySessionInfo(turn.profile.home, turn.sessionId)
    if (info?.status === 'CASCADE_RUN_STATUS_RUNNING') {
      throw new SessionBusyError(`Antigravity session ${turn.sessionId} is currently running in another client`)
    }
  }

  const defaultHome = join(homedir(), '.gemini', 'antigravity')
  // Use `agy --output-format stream-json` for new sessions (so they join the selected Antigravity project)
  // and for resuming CLI-store sessions; skip directly to ACP for desktop-only sessions (~/.gemini/antigravity)
  // to avoid a guaranteed ~2.6s "not found in any store" round-trip on every turn.
  const skipCliPrint = Boolean(turn.sessionId && isDesktopOnlyAntigravitySession(turn.sessionId))
  if (sameDirectory(turn.profile.home, defaultHome) && !skipCliPrint) {
    try {
      return await runAntigravityCliPrint(turn)
    } catch (error) {
      if (!(error instanceof AntigravityTrajectoryNotLoadedError)) throw error
      turn.log?.(`Antigravity 会话 ${turn.sessionId} 不在 CLI 存储目录中，自动回退 ACP 从磁盘续跑`)
    }
  }

  const program = executable(turn.profile.command)
  const env = antigravityEnv(turn.profile.home)

  const args = [
    ...antigravityDataFlags(turn.profile.home),
    ...(turn.permissionMode === 'full-access' ? ['--dangerously-skip-permissions'] : []),
  ]
  const poolKey = JSON.stringify(['acp', program, turn.directory, ...args])
  let sessionId: string | undefined
  const collector = new AssistantSegmentCollector()

  try {
    return await withAntigravityAcp(
      program,
      args,
      env,
      turn.directory,
      turn.signal,
      async client => {
        const meta = turn.instructions
          ? { _meta: { antigravity: { systemPrompt: { append: turn.instructions } } } }
          : {}
        const opened = turn.sessionId
          ? await client.request('session/resume', { sessionId: turn.sessionId, cwd: turn.directory, mcpServers: [], ...meta })
          : await client.request('session/new', { cwd: turn.directory, mcpServers: [], ...meta })
        const resolvedId =
          typeof opened?.sessionId === 'string' && opened.sessionId
            ? opened.sessionId
            : turn.sessionId
        if (!resolvedId || (turn.sessionId && resolvedId !== turn.sessionId)) {
          throw new Error('Antigravity returned an unexpected session ID')
        }
        sessionId = resolvedId
        turn.onSession(resolvedId)
        try {
          await applySessionConfig(client, resolvedId, opened, turn.permissionMode, turn.model)
          const promptResult = await client.request('session/prompt', {
            sessionId: resolvedId,
            prompt: [{ type: 'text', text: turn.prompt }],
          })
          const stopReason = typeof promptResult?.stopReason === 'string' ? promptResult.stopReason : undefined
          if (stopReason && stopReason !== 'end_turn' && stopReason !== 'max_tokens') {
            throw new Error(`Antigravity turn stopped with reason: ${stopReason}`)
          }
          return collector.finalText()
        } finally {
          if (!turn.signal.aborted) {
            await Promise.race([
              client.request('session/close', { sessionId: resolvedId }).catch(() => {}),
              delay(500),
            ])
          }
        }
      },
      {
        autoApprovePermissions: turn.permissionMode !== 'read-only',
        poolKey,
        notify: event => {
          if (event.method !== 'session/update') return
          const params = record(event.params)
          if (!sessionId || (typeof params?.sessionId === 'string' && params.sessionId !== sessionId)) return
          const update = record(params?.update)
          const kind = update?.sessionUpdate
          if (kind === 'agent_message_chunk') {
            const content = record(update?.content)
            if (content?.type === 'text' && typeof content.text === 'string') collector.append(content.text)
          } else if (kind === 'tool_call' || kind === 'tool_call_update' || kind === 'agent_thought_chunk') {
            collector.boundary()
          }
        },
      },
    )
  } catch (error) {
    if (error instanceof ProcessNotStarted || error instanceof SessionBusyError || error instanceof NativeSessionMissing) {
      throw error
    }
    turn.signal.throwIfAborted()
    const message = error instanceof Error ? error.message : String(error)
    if (/authentication required|unauthenticated|sign in|login required/i.test(message)) {
      throw new Error('Antigravity needs a signed-in local account (sign in via Antigravity or `agy`)', { cause: error })
    }
    if (/already running|currently running|session.*busy/i.test(message) && turn.sessionId) {
      throw new SessionBusyError(`Antigravity session ${turn.sessionId} is currently running`)
    }
    const detail = redactDiagnostic(message)
    throw new Error(`Antigravity execution failed${detail ? `: ${detail}` : ''}`, { cause: error })
  }
}
