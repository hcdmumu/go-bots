import type { IncomingFeishuMessage } from '../bot/scope.ts'
import type { FeishuConnectorConfig } from '../shared/types.ts'
import { runLarkCli } from './connector.ts'

export interface FeishuContextMessage {
  messageId: string
  senderName: string
  senderType: string
  createTime: string
  text: string
  msgType?: string
  threadId?: string
  parentId?: string
  replies?: FeishuContextMessage[]
}

export interface FeishuContextCursor {
  lastSeenMessageId?: string
  lastSeenAtMs?: number
  seenIds?: readonly string[]
}

export interface FeishuContextOptions {
  cursor?: FeishuContextCursor
}

export interface FeishuContextFetchResult {
  text: string
  latestMessageId?: string
  latestAtMs?: number
  seenMessageIds: string[]
}

const MAX_CONTEXT_CHARS = 6000
const MAX_SINGLE_MESSAGE_CHARS = 800
const SHORT_THREAD_THRESHOLD = 2
const SHORT_THREAD_MAIN_CHAT_WINDOW = 5

export function feishuContextScopeKey(message: Pick<IncomingFeishuMessage, 'rootId' | 'threadId'>): string {
  if (message.rootId) return `thread:${message.rootId}`
  if (message.threadId) return `thread:${message.threadId}`
  return 'main'
}

export function parseFeishuTimeMs(raw: string | undefined): number | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (/^\d{13,}$/.test(trimmed)) {
    const n = Number(trimmed)
    return Number.isFinite(n) ? n : undefined
  }
  if (/^\d{10}$/.test(trimmed)) {
    const n = Number(trimmed) * 1000
    return Number.isFinite(n) ? n : undefined
  }
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(trimmed)
    ? trimmed.replace(' ', 'T')
    : trimmed
  const parsed = Date.parse(normalized)
  return Number.isFinite(parsed) ? parsed : undefined
}

function extractJson(raw: string): Record<string, unknown> | undefined {
  const start = raw.indexOf('{')
  if (start < 0) return undefined
  try {
    const parsed = JSON.parse(raw.slice(start))
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

function replaceMentionKeys(text: string, rawMentions: unknown): string {
  if (!Array.isArray(rawMentions)) return text
  let out = text
  for (const item of rawMentions) {
    if (!item || typeof item !== 'object') continue
    const m = item as Record<string, unknown>
    if (typeof m.key === 'string' && typeof m.name === 'string' && m.key && m.name) {
      out = out.replaceAll(m.key, `@${m.name}`)
    }
  }
  return out
}

function clip(text: string, max: number): string {
  const cleaned = text.replace(/\r\n/g, '\n').trim()
  return cleaned.length <= max ? cleaned : `${cleaned.slice(0, max - 1)}…`
}

function parseRawMessage(raw: unknown): FeishuContextMessage | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const row = raw as Record<string, unknown>
  const messageId = typeof row.message_id === 'string' ? row.message_id : ''
  if (!messageId) return undefined
  const deleted = row.deleted === true
  const sender = typeof row.sender === 'object' && row.sender !== null ? (row.sender as Record<string, unknown>) : {}
  const senderName =
    (typeof sender.name === 'string' && sender.name.trim()) ||
    (typeof sender.id === 'string' && sender.id.trim()) ||
    'unknown'
  const senderType = typeof sender.sender_type === 'string' ? sender.sender_type : 'user'
  const createTime = typeof row.create_time === 'string' ? row.create_time : ''
  const rawContent = deleted ? '[已撤回/删除]' : typeof row.content === 'string' ? row.content : ''
  const text = clip(replaceMentionKeys(rawContent, row.mentions), MAX_SINGLE_MESSAGE_CHARS)
  const rawReplies = Array.isArray(row.thread_replies) ? row.thread_replies : []
  const replies = rawReplies
    .map(parseRawMessage)
    .filter((item): item is FeishuContextMessage => Boolean(item) && item!.messageId !== messageId)

  return {
    messageId,
    senderName,
    senderType,
    createTime,
    text,
    ...(typeof row.msg_type === 'string' ? { msgType: row.msg_type } : {}),
    ...(typeof row.thread_id === 'string' ? { threadId: row.thread_id } : {}),
    ...(typeof row.parent_id === 'string' ? { parentId: row.parent_id } : {}),
    ...(replies.length > 0 ? { replies } : {}),
  }
}

export function formatContextLines(
  messages: readonly FeishuContextMessage[],
  excludeMessageId: string,
  excludeIds?: ReadonlySet<string>,
): string {
  const lines: string[] = []
  let usedChars = 0

  const appendLine = (line: string): boolean => {
    if (usedChars + line.length + 1 > MAX_CONTEXT_CHARS) return false
    lines.push(line)
    usedChars += line.length + 1
    return true
  }

  for (const msg of messages) {
    if (msg.messageId !== excludeMessageId && !excludeIds?.has(msg.messageId) && msg.text) {
      const tag = msg.senderType === 'user' ? '' : ' [bot]'
      const header = `[${msg.createTime}] ${msg.senderName}${tag} (${msg.messageId}): ${msg.text}`
      if (!appendLine(header)) break
    }
    if (msg.replies && msg.replies.length > 0) {
      for (const reply of msg.replies.slice(-4)) {
        if (reply.messageId === excludeMessageId || excludeIds?.has(reply.messageId) || !reply.text) continue
        const rTag = reply.senderType === 'user' ? '' : ' [bot]'
        const rLine = `  ↳ [${reply.createTime}] ${reply.senderName}${rTag} (${reply.messageId}): ${reply.text}`
        if (!appendLine(rLine)) break
      }
    }
  }
  return lines.join('\n')
}

export function filterMessagesAfterCursor(
  messages: readonly FeishuContextMessage[],
  cursor: FeishuContextCursor,
  currentMessageId: string,
): FeishuContextMessage[] {
  const seenSet = new Set(cursor.seenIds ?? [])
  if (cursor.lastSeenMessageId) seenSet.add(cursor.lastSeenMessageId)
  seenSet.add(currentMessageId)

  let candidates: readonly FeishuContextMessage[] = messages
  if (cursor.lastSeenMessageId) {
    const anchorIndex = messages.findIndex(m => m.messageId === cursor.lastSeenMessageId)
    if (anchorIndex >= 0) {
      candidates = messages.slice(anchorIndex + 1)
    }
  }

  const out: FeishuContextMessage[] = []
  for (const msg of candidates) {
    if (seenSet.has(msg.messageId)) continue
    if (cursor.lastSeenAtMs !== undefined) {
      const msgTime = parseFeishuTimeMs(msg.createTime)
      if (msgTime !== undefined && msgTime < cursor.lastSeenAtMs) continue
    }
    const filteredReplies = msg.replies?.filter(reply => {
      if (seenSet.has(reply.messageId)) return false
      if (cursor.lastSeenAtMs !== undefined) {
        const replyTime = parseFeishuTimeMs(reply.createTime)
        if (replyTime !== undefined && replyTime < cursor.lastSeenAtMs) return false
      }
      return true
    })
    out.push({
      ...msg,
      ...(filteredReplies && filteredReplies.length > 0 ? { replies: filteredReplies } : { replies: undefined }),
    })
  }
  return out
}

function collectObservedCursorMeta(
  message: Pick<IncomingFeishuMessage, 'messageId' | 'createTime'>,
  lists: Array<readonly FeishuContextMessage[]>,
  parentMsg?: FeishuContextMessage,
): { latestMessageId?: string; latestAtMs?: number; seenMessageIds: string[] } {
  const seen = new Set<string>([message.messageId])
  let latestMessageId: string | undefined = message.messageId
  let latestAtMs = parseFeishuTimeMs(message.createTime)

  const visit = (msg: FeishuContextMessage) => {
    seen.add(msg.messageId)
    const ts = parseFeishuTimeMs(msg.createTime)
    if (ts !== undefined && (latestAtMs === undefined || ts >= latestAtMs)) {
      latestAtMs = ts
      latestMessageId = msg.messageId
    }
    if (msg.replies) {
      for (const r of msg.replies) visit(r)
    }
  }

  for (const list of lists) {
    for (const msg of list) visit(msg)
  }
  if (parentMsg) seen.add(parentMsg.messageId)

  return {
    latestMessageId,
    ...(latestAtMs !== undefined ? { latestAtMs } : {}),
    seenMessageIds: [...seen],
  }
}

export function assembleFeishuContext(params: {
  message: Pick<IncomingFeishuMessage, 'messageId' | 'createTime' | 'threadId' | 'rootId' | 'parentId'>
  threadMsgs: readonly FeishuContextMessage[]
  recentMsgs: readonly FeishuContextMessage[]
  parentMsg?: FeishuContextMessage
  cursor?: FeishuContextCursor
}): FeishuContextFetchResult {
  const { message, threadMsgs, recentMsgs, parentMsg, cursor } = params
  const isThread = Boolean(message.threadId || message.rootId)
  const sections: string[] = []

  if (cursor) {
    const newThreadMsgs = isThread ? filterMessagesAfterCursor(threadMsgs, cursor, message.messageId) : []
    const newRecentMsgs = !isThread ? filterMessagesAfterCursor(recentMsgs, cursor, message.messageId) : []
    const includedIds = new Set<string>([
      ...newThreadMsgs.map(m => m.messageId),
      ...newRecentMsgs.map(m => m.messageId),
      ...(cursor.seenIds ?? []),
    ])
    if (cursor.lastSeenMessageId) includedIds.add(cursor.lastSeenMessageId)

    if (parentMsg && parentMsg.messageId !== message.messageId && !includedIds.has(parentMsg.messageId) && parentMsg.text) {
      const tag = parentMsg.senderType === 'user' ? '' : ' [bot]'
      sections.push(
        `[Replied-To Message]\n[${parentMsg.createTime}] ${parentMsg.senderName}${tag} (${parentMsg.messageId}): ${parentMsg.text}`,
      )
    }

    if (newThreadMsgs.length > 0) {
      const text = formatContextLines(newThreadMsgs, message.messageId)
      if (text) sections.push(`[New messages in this thread since your last reply]\n${text}`)
    }

    if (newRecentMsgs.length > 0) {
      const text = formatContextLines(newRecentMsgs, message.messageId)
      if (text) sections.push(`[New messages in this chat since your last reply]\n${text}`)
    }

    const meta = collectObservedCursorMeta(message, [threadMsgs, recentMsgs], parentMsg)
    return { text: sections.join('\n\n'), ...meta }
  }

  // First contact with this chat/thread scope: bounded background window.
  const threadIds = new Set(threadMsgs.map(m => m.messageId))
  const filteredRecent = recentMsgs.filter(m => !threadIds.has(m.messageId))
  const alreadyCoveredIds = new Set<string>([
    ...threadMsgs.map(m => m.messageId),
    ...filteredRecent.map(m => m.messageId),
  ])

  if (
    parentMsg &&
    parentMsg.messageId !== message.messageId &&
    !alreadyCoveredIds.has(parentMsg.messageId) &&
    parentMsg.text
  ) {
    const tag = parentMsg.senderType === 'user' ? '' : ' [bot]'
    sections.push(
      `[Replied-To Message]\n[${parentMsg.createTime}] ${parentMsg.senderName}${tag} (${parentMsg.messageId}): ${parentMsg.text}`,
    )
  }

  if (threadMsgs.length > 0) {
    const threadText = formatContextLines(threadMsgs, message.messageId)
    if (threadText) {
      sections.push(`[Current Feishu Thread Context]\n${threadText}`)
    }
  }

  if (filteredRecent.length > 0) {
    const recentText = formatContextLines(filteredRecent, message.messageId)
    if (recentText) {
      sections.push(`[Recent Feishu Chat History]\n${recentText}`)
    }
  }

  const meta = collectObservedCursorMeta(message, [threadMsgs, filteredRecent], parentMsg)
  return { text: sections.join('\n\n'), ...meta }
}

async function fetchRecentChatMessages(
  connector: FeishuConnectorConfig,
  chatId: string,
  pageSize = 10,
): Promise<FeishuContextMessage[]> {
  const raw = await runLarkCli(
    connector.cli,
    [
      'im',
      '+chat-messages-list',
      '--as',
      'bot',
      '--chat-id',
      chatId,
      '--page-size',
      String(pageSize),
      '--no-reactions',
      '--format',
      'json',
    ],
    { timeoutMs: 6_000 },
  )
  const parsed = extractJson(raw)
  const data = (parsed?.data as Record<string, unknown> | undefined) ?? parsed
  const items = Array.isArray(data?.messages) ? data.messages : []
  // lark-cli returns newest-first by default; reverse to chronological order.
  return items
    .map(parseRawMessage)
    .filter((item): item is FeishuContextMessage => Boolean(item))
    .reverse()
}

async function fetchThreadMessages(
  connector: FeishuConnectorConfig,
  threadRef: string,
  pageSize = 15,
): Promise<FeishuContextMessage[]> {
  const raw = await runLarkCli(
    connector.cli,
    [
      'im',
      '+threads-messages-list',
      '--as',
      'bot',
      '--thread',
      threadRef,
      '--page-size',
      String(pageSize),
      '--no-reactions',
      '--format',
      'json',
    ],
    { timeoutMs: 6_000 },
  )
  const parsed = extractJson(raw)
  const data = (parsed?.data as Record<string, unknown> | undefined) ?? parsed
  const items = Array.isArray(data?.messages) ? data.messages : []
  return items
    .map(parseRawMessage)
    .filter((item): item is FeishuContextMessage => Boolean(item))
}

async function fetchSingleMessage(
  connector: FeishuConnectorConfig,
  messageId: string,
): Promise<FeishuContextMessage | undefined> {
  const raw = await runLarkCli(
    connector.cli,
    ['im', '+messages-mget', '--as', 'bot', '--message-ids', messageId, '--no-reactions', '--format', 'json'],
    { timeoutMs: 5_000 },
  )
  const parsed = extractJson(raw)
  const data = (parsed?.data as Record<string, unknown> | undefined) ?? parsed
  const items = Array.isArray(data?.messages) ? data.messages : []
  return parseRawMessage(items[0])
}

/**
 * Fetches Feishu context with cursor awareness:
 * - First contact (`!options?.cursor`): bounded background snapshot (thread history, plus a short main-chat
 *   window only if the thread is brand new; or main-chat history when outside a thread).
 * - Follow-ups (`options?.cursor`): only new messages after the cursor in the current thread/chat, plus
 *   any explicitly quoted `parentId` not yet seen by this session.
 * Always best-effort: failures degrade gracefully without blocking the bot's reply.
 */
export async function fetchFeishuMessageContextDetailed(
  connector: FeishuConnectorConfig,
  message: IncomingFeishuMessage,
  messageCount = 10,
  options?: FeishuContextOptions,
): Promise<FeishuContextFetchResult> {
  const limit = Math.min(Math.max(Math.trunc(messageCount), 0), 50)
  const cursor = options?.cursor
  const fallbackSeen = [message.messageId]
  const fallbackAt = parseFeishuTimeMs(message.createTime)

  if (limit === 0) {
    return {
      text: '',
      latestMessageId: message.messageId,
      ...(fallbackAt !== undefined ? { latestAtMs: fallbackAt } : {}),
      seenMessageIds: fallbackSeen,
    }
  }

  const threadTarget = message.threadId || message.rootId
  const isThread = Boolean(threadTarget)

  let threadMsgs: FeishuContextMessage[] = []
  let recentMsgs: FeishuContextMessage[] = []

  if (isThread && threadTarget) {
    threadMsgs = await fetchThreadMessages(connector, threadTarget, limit).catch(() => [])
    // Only on first contact with a very short thread (<= 2 prior messages), fetch a small main-chat window
    // so the bot has context for why the thread was started without drowning in unrelated chat noise.
    if (!cursor) {
      const priorThreadCount = threadMsgs.filter(m => m.messageId !== message.messageId).length
      if (priorThreadCount <= SHORT_THREAD_THRESHOLD) {
        const smallLimit = Math.min(limit, SHORT_THREAD_MAIN_CHAT_WINDOW)
        recentMsgs = await fetchRecentChatMessages(connector, message.chatId, smallLimit).catch(() => [])
      }
    }
  } else {
    recentMsgs = await fetchRecentChatMessages(connector, message.chatId, limit).catch(() => [])
  }

  // Fetch explicitly replied-to message whenever it is not already covered by fetched messages or prior cursor.
  let parentMsg: FeishuContextMessage | undefined
  if (message.parentId && message.parentId !== message.messageId) {
    const alreadySeen = new Set<string>([
      ...threadMsgs.map(m => m.messageId),
      ...recentMsgs.map(m => m.messageId),
      ...(cursor?.seenIds ?? []),
    ])
    if (cursor?.lastSeenMessageId) alreadySeen.add(cursor.lastSeenMessageId)
    if (!alreadySeen.has(message.parentId)) {
      parentMsg = await fetchSingleMessage(connector, message.parentId).catch(() => undefined)
    }
  }

  return assembleFeishuContext({
    message,
    threadMsgs,
    recentMsgs,
    parentMsg,
    cursor,
  })
}

/** Backwards-compatible wrapper returning only the formatted context text. */
export async function fetchFeishuMessageContext(
  connector: FeishuConnectorConfig,
  message: IncomingFeishuMessage,
  messageCount = 10,
  options?: FeishuContextOptions,
): Promise<string> {
  const result = await fetchFeishuMessageContextDetailed(connector, message, messageCount, options)
  return result.text
}
