import { open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { executable } from '../infra/executable.ts'
import type { PreviewMessage } from '../shared/types.ts'
import { antigravityDataFlags, antigravityEnv, checkAntigravity, withAntigravityAcp } from './antigravity-acp.ts'
import { withCodexServer } from './codex-server.ts'
import type { HistoryView, ResolvedProfile } from './types.ts'
import {
  antigravityFullTranscriptPath,
  antigravityResumeCommand,
  antigravitySessionInfo,
  antigravityTranscriptPath,
  checkCodex,
  claudeResumeCommand,
  claudeTranscriptPath,
  json,
  record,
} from './native-sessions.ts'

type Row = Record<string, unknown>
const MAX_BYTES = 4 * 1024 * 1024
const MAX_STEPS = 400
const MAX_CHARS = 128 * 1024
const HISTORY_TURNS = 20

const rows = (value: unknown): Row[] =>
  Array.isArray(value) ? value.map(record).filter((entry): entry is Row => !!entry) : []

function userText(content: unknown): string {
  if (typeof content === 'string') return content
  return rows(content)
    .map(block => {
      if (block.type === 'text') return block.text
      if (block.type === 'mention' || block.type === 'skill') return '@' + (block.name ?? block.path ?? '')
      if (block.type === 'image' || block.type === 'localImage') return '[图片]'
      return ''
    })
    .filter((text): text is string => typeof text === 'string' && text.length > 0)
    .join('\n')
}

function history(messages: PreviewMessage[], running: boolean, truncated: boolean): HistoryView {
  let bytes = 0
  let start = messages.length
  while (start > 0 && messages.length - start < MAX_STEPS) {
    const message = messages[start - 1]!
    if (message.text.length > MAX_CHARS) {
      message.text = message.text.slice(0, MAX_CHARS) + '…'
      truncated = true
    }
    if (message.output && message.output.length > MAX_CHARS) {
      message.output = message.output.slice(0, MAX_CHARS) + '…'
      truncated = true
    }
    bytes += Buffer.byteLength(message.text) + Buffer.byteLength(message.output ?? '')
    if (bytes > MAX_BYTES) break
    start--
  }
  return { messages: messages.slice(start), running, truncated: truncated || start > 0 }
}

function codexSteps(turns: Row[]): PreviewMessage[] {
  const messages: PreviewMessage[] = []
  for (const turn of turns) {
    for (const item of rows(turn.items)) {
      if (item.type === 'userMessage') {
        const text = userText(item.content)
        if (text) messages.push({ role: 'user', text })
      } else if ((item.type === 'agentMessage' || item.type === 'plan') && typeof item.text === 'string') {
        messages.push({ role: 'assistant', text: item.text })
      } else if (item.type === 'commandExecution') {
        messages.push({
          role: 'assistant',
          tool: 'shell',
          text: String(item.command ?? rows(item.commandActions)[0]?.command ?? ''),
          ...(typeof item.aggregatedOutput === 'string' ? { output: item.aggregatedOutput } : {}),
          ...(typeof item.exitCode === 'number' ? { exitCode: item.exitCode } : {}),
        })
      } else if (item.type === 'mcpToolCall' || item.type === 'dynamicToolCall') {
        messages.push({ role: 'assistant', tool: String(item.tool ?? item.type), text: JSON.stringify(item.arguments ?? {}, null, 2) })
      } else if (item.type === 'fileChange') {
        const changes = rows(item.changes)
        messages.push({
          role: 'assistant',
          tool: 'fileChange',
          text: changes.map(c => String(c.path ?? '')).join('\n'),
          output: changes.map(c => c.diff).filter(diff => typeof diff === 'string').join('\n'),
        })
      }
    }
  }
  return messages
}

export async function previewCodex(profile: ResolvedProfile, id: string, directory: string, busy: boolean): Promise<HistoryView> {
  await checkCodex(profile, id, directory)
  const program = executable(profile.command)
  return withCodexServer(program, { ...process.env, CODEX_HOME: profile.home }, tmpdir(), AbortSignal.timeout(12_000), async server => {
    let page: Record<string, unknown> | undefined
    try {
      page = await server.request('thread/turns/list', {
        threadId: id,
        sortDirection: 'desc',
        itemsView: 'full',
        limit: HISTORY_TURNS,
      })
    } catch (error) {
      if (!(error instanceof Error && /not materialized/i.test(error.message))) throw error
      page = { data: [] }
    }
    const turns = rows(page?.data).reverse()
    return {
      ...history(codexSteps(turns), busy || turns.at(-1)?.status === 'inProgress', !!page?.nextCursor),
      nativeUrl: 'codex://threads/' + id,
    }
  })
}

function mainChain(lines: Row[]): Row[] {
  const byUuid = new Map<string, Row>()
  let leaf: Row | undefined
  for (const line of lines) {
    if (typeof line.uuid !== 'string') continue
    byUuid.set(line.uuid, line)
    if (!line.isSidechain && ['user', 'assistant', 'system', 'attachment'].includes(String(line.type))) leaf = line
  }
  if (!leaf) return lines.filter(line => !line.isSidechain)
  const chain: Row[] = []
  const seen = new Set<Row>()
  while (leaf && !seen.has(leaf)) {
    seen.add(leaf)
    if (!leaf.isSidechain) chain.push(leaf)
    leaf = typeof leaf.parentUuid === 'string' ? byUuid.get(leaf.parentUuid) : undefined
  }
  return chain.reverse()
}

export async function previewClaude(profile: ResolvedProfile, id: string, directory: string, busy: boolean): Promise<HistoryView> {
  const file = await open(await claudeTranscriptPath(profile, id, directory), 'r')
  try {
    const { size } = await file.stat()
    const start = Math.max(0, size - MAX_BYTES)
    const data = Buffer.alloc(size - start)
    let read = 0
    while (read < data.length) {
      const { bytesRead } = await file.read(data, read, data.length - read, start + read)
      if (!bytesRead) break
      read += bytesRead
    }
    const lines = data.toString('utf8', 0, read).split('\n').slice(start ? 1 : 0)
    const messages: PreviewMessage[] = []
    const calls = new Map<string, PreviewMessage>()
    for (const line of mainChain(lines.map(json).filter((row): row is Row => !!row && row.sessionId === id))) {
      if (line.isMeta || line.isCompactSummary || line.isVisibleInTranscriptOnly) continue
      const content = record(line.message)?.content
      if (line.type === 'user') {
        for (const block of rows(content)) {
          if (block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue
          const call = calls.get(block.tool_use_id)
          if (call) call.output = userText(block.content)
        }
        const text = userText(content)
        if (text && !/^\s*(?:<(?:local-command-|command-name>|command-message>)|\[Request interrupted by user)/.test(text)) {
          messages.push({ role: 'user', text })
        }
      } else if (line.type === 'assistant') {
        if (typeof content === 'string') messages.push({ role: 'assistant', text: content })
        for (const block of rows(content)) {
          if (block.type === 'text' && typeof block.text === 'string') messages.push({ role: 'assistant', text: block.text })
          if (block.type === 'tool_use') {
            const call: PreviewMessage = { role: 'assistant', tool: String(block.name ?? 'tool'), text: JSON.stringify(block.input ?? {}, null, 2) }
            messages.push(call)
            if (typeof block.id === 'string') calls.set(block.id, call)
          }
        }
      }
    }
    return { ...history(messages, busy, start > 0), resumeCommand: claudeResumeCommand(profile, id, directory) }
  } finally {
    await file.close()
  }
}

function appendChunk(messages: PreviewMessage[], role: 'user' | 'assistant', chunk: string) {
  if (!chunk) return
  const last = messages.at(-1)
  if (last && last.role === role && !last.tool) last.text += chunk
  else messages.push({ role, text: chunk })
}

function unwrapAntigravityUserInput(raw: string): string {
  const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(raw)
  return (match ? match[1]! : raw).trim()
}

export async function previewAntigravity(profile: ResolvedProfile, id: string, directory: string, busy: boolean): Promise<HistoryView> {
  await checkAntigravity(profile, id, directory)
  const info = antigravitySessionInfo(profile.home, id)
  const running = busy || info?.status === 'CASCADE_RUN_STATUS_RUNNING'
  const resumeCommand = antigravityResumeCommand(profile, id, directory)
  const cliHome = join(dirname(profile.home), 'antigravity-cli')
  const transcriptCandidates = [
    antigravityFullTranscriptPath(profile.home, id),
    antigravityFullTranscriptPath(cliHome, id),
    antigravityTranscriptPath(profile.home, id),
    antigravityTranscriptPath(cliHome, id),
  ]

  for (const transcriptPath of transcriptCandidates) {
    try {
      const file = await open(transcriptPath, 'r')
      try {
        const { size } = await file.stat()
        const start = Math.max(0, size - MAX_BYTES)
        const data = Buffer.alloc(size - start)
        let read = 0
        while (read < data.length) {
          const { bytesRead } = await file.read(data, read, data.length - read, start + read)
          if (!bytesRead) break
          read += bytesRead
        }
        const lines = data.toString('utf8', 0, read).split('\n').slice(start ? 1 : 0)
        const messages: PreviewMessage[] = []
        for (const line of lines.map(json).filter((entry): entry is Row => !!entry)) {
          if (line.type === 'USER_INPUT' && typeof line.content === 'string') {
            const text = unwrapAntigravityUserInput(line.content)
            if (text) messages.push({ role: 'user', text })
          } else if (line.type === 'PLANNER_RESPONSE') {
            if (typeof line.content === 'string' && line.content.trim()) {
              messages.push({ role: 'assistant', text: line.content })
            }
            for (const call of rows(line.tool_calls)) {
              const name = typeof call.name === 'string' && call.name ? call.name : 'tool'
              const args = call.args !== undefined ? JSON.stringify(call.args, null, 2) : ''
              messages.push({ role: 'assistant', tool: name, text: args })
            }
          }
        }
        return { ...history(messages, running, start > 0), resumeCommand }
      } finally {
        await file.close()
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }

  const program = executable(profile.command)
  const flags = antigravityDataFlags(profile.home)
  const messages: PreviewMessage[] = []
  try {
    await withAntigravityAcp(
      program,
      flags,
      antigravityEnv(profile.home),
      directory,
      AbortSignal.timeout(12_000),
      async client => {
        await client.request('session/load', { sessionId: id, cwd: directory, mcpServers: [] })
        await client.request('session/close', { sessionId: id }).catch(() => {})
      },
      {
        poolKey: JSON.stringify(['acp', program, ...flags]),
        notify: event => {
          if (event.method !== 'session/update') return
          const params = record(event.params)
          if (typeof params?.sessionId === 'string' && params.sessionId !== id) return
          const update = record(params?.update)
          const content = record(update?.content)
          const text = content?.type === 'text' && typeof content.text === 'string' ? content.text : ''
          if (update?.sessionUpdate === 'user_message_chunk') appendChunk(messages, 'user', text)
          else if (update?.sessionUpdate === 'agent_message_chunk') appendChunk(messages, 'assistant', text)
          else if (update?.sessionUpdate === 'tool_call') {
            const title = typeof update.title === 'string' ? update.title : typeof update.kind === 'string' ? update.kind : 'tool'
            messages.push({ role: 'assistant', tool: title, text: update.rawInput ? JSON.stringify(update.rawInput, null, 2) : '' })
          }
        },
      },
    )
  } catch {
    // Fallback to empty history if replay is unavailable.
  }
  return { ...history(messages, running, false), resumeCommand }
}
