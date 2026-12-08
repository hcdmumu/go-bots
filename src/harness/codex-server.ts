import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface, type Interface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { json, record, redactDiagnostic } from './native-sessions.ts'

const DEFAULT_POOL_IDLE_MS = 5 * 60_000
const MAX_IDLE_PER_KEY = 2

export interface CodexServer {
  request(method: string, params: Record<string, unknown>): Promise<Record<string, unknown> | undefined>
  read(): Promise<Record<string, unknown>>
}

interface PooledCodexConn {
  readonly child: ChildProcessWithoutNullStreams
  readonly reader: Interface
  readonly lines: AsyncIterator<string>
  readonly closed: Promise<void>
  sequence: number
  stderr: string
  dead: boolean
  initialized: boolean
  idleTimer?: ReturnType<typeof setTimeout>
  poolKey?: string
  destroy(graceMs?: number): Promise<void>
  killNow(): void
}

const idlePool = new Map<string, PooledCodexConn[]>()
const allLiveConns = new Set<PooledCodexConn>()
let exitHookRegistered = false

function poolIdleMs(): number {
  const raw = Number(process.env.GO_BOTS_CODEX_IDLE_MS)
  return Number.isFinite(raw) && raw >= 0 ? Math.trunc(raw) : DEFAULT_POOL_IDLE_MS
}

function registerExitHook(): void {
  if (exitHookRegistered) return
  exitHookRegistered = true
  process.once('exit', () => {
    for (const conn of allLiveConns) conn.killNow()
    idlePool.clear()
    allLiveConns.clear()
  })
}

function evictFromPool(conn: PooledCodexConn): void {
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

function checkoutPool(poolKey: string): PooledCodexConn | undefined {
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

function returnToPool(poolKey: string, conn: PooledCodexConn): void {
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
    void conn.destroy(300)
  }, ttl)
  conn.idleTimer.unref?.()
  list.push(conn)
  idlePool.set(poolKey, list)
}

export async function closeCodexPools(): Promise<void> {
  const conns: PooledCodexConn[] = []
  for (const list of idlePool.values()) conns.push(...list)
  idlePool.clear()
  await Promise.allSettled(
    conns.map(conn => {
      if (conn.idleTimer) clearTimeout(conn.idleTimer)
      return conn.destroy(300)
    }),
  )
}

function spawnCodexConn(program: string, env: NodeJS.ProcessEnv, cwd: string): PooledCodexConn {
  registerExitHook()
  const child = spawn(program, ['app-server', '--listen', 'stdio://'], {
    cwd,
    detached: true,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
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

  const conn: PooledCodexConn = {
    child,
    reader,
    lines,
    closed,
    sequence: 0,
    stderr: '',
    dead: false,
    initialized: false,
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
      })())
    },
  }

  allLiveConns.add(conn)
  child.stdin.on('error', () => {})
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    conn.stderr = (conn.stderr + chunk).slice(-4096)
  })
  const onEnd = () => {
    conn.dead = true
    evictFromPool(conn)
    allLiveConns.delete(conn)
    resolveClosed()
  }
  child.once('error', onEnd)
  child.once('close', onEnd)

  return conn
}

export async function withCodexServer<T>(
  program: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
  signal: AbortSignal,
  run: (server: CodexServer) => Promise<T>,
  notify?: (event: Record<string, unknown>) => void,
): Promise<T> {
  signal.throwIfAborted()
  const poolKey = JSON.stringify([program, env.CODEX_HOME ?? '', cwd])
  const conn = checkoutPool(poolKey) ?? spawnCodexConn(program, env, cwd)

  const onAbort = () => {
    conn.dead = true
    conn.killNow()
  }
  signal.addEventListener('abort', onAbort, { once: true })
  if (signal.aborted) onAbort()

  const send = (value: unknown) => conn.child.stdin.write(JSON.stringify(value) + '\n')
  const failure = (message?: unknown) => {
    signal.throwIfAborted()
    const errLines = conn.stderr.trim().split(/\r?\n/).filter(Boolean)
    return new Error(
      redactDiagnostic(
        (typeof message === 'string' ? message : undefined) ||
          errLines.findLast(line => /^error:/i.test(line)) ||
          errLines.at(-1),
      ) || 'Codex App Server closed the connection',
    )
  }

  async function read(): Promise<Record<string, unknown>> {
    for (;;) {
      const line = await conn.lines.next()
      if (line.done) throw failure()
      const event = json(line.value)
      if (!event) continue
      if (event.method && event.id !== undefined) {
        send({ id: event.id, error: { code: -32601, message: 'Interactive requests are unavailable in go-bots' } })
        continue
      }
      if (event.method) notify?.(event)
      return event
    }
  }

  async function request(method: string, params: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
    const id = ++conn.sequence
    send({ id, method, params })
    for (;;) {
      const event = await read()
      if (event.id !== id) continue
      const err = record(event.error)
      if (err) throw failure(err.message)
      return record(event.result)
    }
  }

  let clean = false
  try {
    if (!conn.initialized) {
      await request('initialize', { clientInfo: { name: 'go-bots', version: '0.1.0' } })
      send({ method: 'initialized', params: {} })
      conn.initialized = true
    }
    const result = await run({ request, read })
    clean = true
    return result
  } finally {
    signal.removeEventListener('abort', onAbort)
    if (clean && !signal.aborted && !conn.dead) {
      returnToPool(poolKey, conn)
    } else {
      await conn.destroy(signal.aborted ? 300 : 1500)
    }
  }
}
