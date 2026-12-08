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

const MAX_CONTEXT_CHARS = 6000
const MAX_SINGLE_MESSAGE_CHARS = 800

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

export function formatContextLines(messages: readonly FeishuContextMessage[], excludeMessageId: string): string {
  const lines: string[] = []
  let usedChars = 0

  const appendLine = (line: string): boolean => {
    if (usedChars + line.length + 1 > MAX_CONTEXT_CHARS) return false
    lines.push(line)
    usedChars += line.length + 1
    return true
  }

  for (const msg of messages) {
    if (msg.messageId !== excludeMessageId && msg.text) {
      const tag = msg.senderType === 'user' ? '' : ' [bot]'
      const header = `[${msg.createTime}] ${msg.senderName}${tag} (${msg.messageId}): ${msg.text}`
      if (!appendLine(header)) break
    }
    if (msg.replies && msg.replies.length > 0) {
      for (const reply of msg.replies.slice(-4)) {
        if (reply.messageId === excludeMessageId || !reply.text) continue
        const rTag = reply.senderType === 'user' ? '' : ' [bot]'
        const rLine = `  ↳ [${reply.createTime}] ${reply.senderName}${rTag} (${reply.messageId}): ${reply.text}`
        if (!appendLine(rLine)) break
      }
    }
  }
  return lines.join('\n')
}

async function fetchRecentChatMessages(
  connector: FeishuConnectorConfig,
  chatId: string,
  pageSize = 12,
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
 * Fetches recent chat history and (when applicable) the current thread / replied-to message.
 * Always best-effort: failures degrade gracefully without blocking the bot's reply.
 */
export async function fetchFeishuMessageContext(
  connector: FeishuConnectorConfig,
  message: IncomingFeishuMessage,
  messageCount = 12,
): Promise<string> {
  const limit = Math.min(Math.max(Math.trunc(messageCount), 0), 50)
  if (limit === 0) return ''

  const sections: string[] = []
  const threadTarget = message.threadId || message.rootId
  const [threadMsgs, recentMsgs, parentMsg] = await Promise.all([
    threadTarget ? fetchThreadMessages(connector, threadTarget, limit).catch(() => []) : Promise.resolve([]),
    fetchRecentChatMessages(connector, message.chatId, limit).catch(() => []),
    message.parentId && message.parentId !== message.rootId
      ? fetchSingleMessage(connector, message.parentId).catch(() => undefined)
      : Promise.resolve(undefined),
  ])

  if (parentMsg && parentMsg.messageId !== message.messageId && parentMsg.text) {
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

  if (recentMsgs.length > 0) {
    const seen = new Set(threadMsgs.map(m => m.messageId))
    const filteredRecent = recentMsgs.filter(m => !seen.has(m.messageId))
    const recentText = formatContextLines(filteredRecent, message.messageId)
    if (recentText) {
      sections.push(`[Recent Feishu Chat History]\n${recentText}`)
    }
  }

  return sections.join('\n\n')
}
