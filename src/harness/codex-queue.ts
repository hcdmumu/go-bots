import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { open, stat } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import type { TurnRequest } from './types.ts'
import { codexSessionPath, CodexWriterConflict, json, record, redactDiagnostic } from './native-sessions.ts'

const DEFAULT_POLL_MS = 1000
const DEFAULT_PICKUP_TIMEOUT_MS = 60_000

function extractAgentText(item: Record<string, unknown> | undefined): string | undefined {
  const content = item?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return undefined
  const parts = content
    .map(record)
    .map(block => (typeof block?.text === 'string' ? block.text : ''))
    .filter(Boolean)
  return parts.length ? parts.join('\n') : undefined
}

async function enqueueMessage(
  program: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
  sessionId: string,
  message: string,
  signal: AbortSignal,
): Promise<string> {
  const child = spawn(program, ['queue', '--thread', sessionId, '--message', message], {
    cwd,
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
  signal.addEventListener('abort', stop, { once: true })
  if (signal.aborted) stop()
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout = (stdout + chunk).slice(-4096)
  })
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-4096)
  })
  try {
    const [exitCode] = await once(child, 'close')
    if (signal.aborted) throw new Error('Codex queue turn was stopped or timed out')
    if (exitCode !== 0) {
      const detail = redactDiagnostic(stderr.trim() || stdout.trim())
      throw new Error(`Codex queue failed${detail ? `: ${detail}` : ''}`)
    }
    return stdout.trim()
  } finally {
    signal.removeEventListener('abort', stop)
    clearTimeout(force)
    kill('SIGKILL')
  }
}

async function readAppendedLines(path: string, offset: number): Promise<{ nextOffset: number; lines: string[] }> {
  const info = await stat(path)
  if (info.size <= offset) return { nextOffset: offset, lines: [] }
  const length = info.size - offset
  const buffer = Buffer.alloc(length)
  const file = await open(path, 'r')
  try {
    let read = 0
    while (read < length) {
      const { bytesRead } = await file.read(buffer, read, length - read, offset + read)
      if (!bytesRead) break
      read += bytesRead
    }
    const slice = buffer.subarray(0, read)
    const lastNewline = slice.lastIndexOf(0x0a)
    if (lastNewline < 0) return { nextOffset: offset, lines: [] }
    const text = slice.subarray(0, lastNewline).toString('utf8')
    return { nextOffset: offset + lastNewline + 1, lines: text.split(/\r?\n/).filter(Boolean) }
  } finally {
    await file.close()
  }
}

export async function runCodexQueuedTurn(program: string, env: NodeJS.ProcessEnv, turn: TurnRequest): Promise<string> {
  const sessionId = turn.sessionId
  if (!sessionId) throw new Error('Codex queue fallback requires an existing session ID')

  turn.log?.(`Codex 会话 ${sessionId} 正被其他客户端占用，自动转为 codex queue 转发执行`)
  const rolloutPath = await codexSessionPath(turn.profile, sessionId, turn.directory)
  let offset = (await stat(rolloutPath)).size
  const marker = `[go-bots-queue:${randomUUID()}]`
  const queuedMessage = `${marker}\n${turn.prompt}`
  try {
    await enqueueMessage(program, env, turn.directory, sessionId, queuedMessage, turn.signal)
  } catch (error) {
    if (turn.signal.aborted) throw error
    throw new CodexWriterConflict(sessionId)
  }
  turn.onSession(sessionId)

  const queuedAt = Date.now()
  let activeTurnId: string | undefined
  let matchedTurnId: string | undefined
  let pendingMarkerMatch = false
  const lastAgentText = new Map<string, string>()
  const completed = new Map<string, string>()
  const aborted = new Map<string, string>()

  const lockTurn = (turnId: string) => {
    if (matchedTurnId) return
    matchedTurnId = turnId
    pendingMarkerMatch = false
  }

  for (;;) {
    if (turn.signal.aborted) throw new Error('Codex turn was stopped or timed out')
    const { nextOffset, lines } = await readAppendedLines(rolloutPath, offset)
    offset = nextOffset
    for (const line of lines) {
      const row = json(line)
      if (!row) continue
      const payload = record(row.payload)
      if (row.type === 'event_msg' && payload) {
        const turnId = typeof payload.turn_id === 'string' ? payload.turn_id : undefined
        if (payload.type === 'task_started' && turnId) {
          activeTurnId = turnId
          if (pendingMarkerMatch && !matchedTurnId) lockTurn(turnId)
        } else if (payload.type === 'item_completed' && turnId) {
          const item = record(payload.item)
          if (item?.type === 'AgentMessage') {
            const text = extractAgentText(item)
            if (text) lastAgentText.set(turnId, text)
          } else if (!matchedTurnId && line.includes(marker)) {
            lockTurn(turnId)
          }
        } else if (payload.type === 'task_complete' && turnId) {
          const text =
            typeof payload.last_agent_message === 'string'
              ? payload.last_agent_message
              : (lastAgentText.get(turnId) ?? '')
          completed.set(turnId, text)
        } else if (payload.type === 'turn_aborted' && turnId) {
          aborted.set(turnId, typeof payload.reason === 'string' ? payload.reason : 'interrupted')
        } else if (payload.type === 'user_message' && !matchedTurnId && line.includes(marker)) {
          if (turnId ?? activeTurnId) lockTurn((turnId ?? activeTurnId)!)
          else pendingMarkerMatch = true
        }
      } else if (row.type === 'response_item' && payload) {
        const meta = record(payload.internal_chat_message_metadata_passthrough)
        const turnId = (typeof meta?.turn_id === 'string' ? meta.turn_id : undefined) ?? activeTurnId
        if (payload.role === 'assistant' && turnId) {
          const text = extractAgentText(payload)
          if (text) lastAgentText.set(turnId, text)
        } else if (payload.role === 'user' && !matchedTurnId && line.includes(marker)) {
          if (turnId) lockTurn(turnId)
          else pendingMarkerMatch = true
        }
      }
    }

    if (matchedTurnId && aborted.has(matchedTurnId)) {
      throw new Error(`Codex queued turn was aborted (${aborted.get(matchedTurnId)})`)
    }
    if (matchedTurnId && completed.has(matchedTurnId)) {
      return completed.get(matchedTurnId)!.trim()
    }
    if (!matchedTurnId && Date.now() - queuedAt > DEFAULT_PICKUP_TIMEOUT_MS) {
      throw new CodexWriterConflict(sessionId)
    }
    await delay(DEFAULT_POLL_MS, undefined, { signal: turn.signal }).catch(() => {})
  }
}
