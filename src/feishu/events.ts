import { z } from 'zod'
import type { IncomingFeishuMessage } from '../bot/scope.ts'

const RawEventSchema = z.object({
  message_id: z.string(),
  chat_id: z.string(),
  chat_type: z.enum(['p2p', 'group']),
  sender_id: z.string(),
  sender_type: z.enum(['user', 'bot']),
  content: z.string(),
  create_time: z.string(),
  mentions: z
    .array(
      z.object({
        id: z.string(),
        key: z.string().optional(),
        name: z.string().optional(),
      }),
    )
    .default([]),
  root_id: z.string().optional(),
  parent_id: z.string().optional(),
  reply_to: z.string().optional(),
  thread_id: z.string().optional(),
})

function replaceMentionKeys(text: string, mentions: { key?: string; name?: string }[]): string {
  return mentions.reduce(
    (result, mention) => (mention.key && mention.name ? result.replaceAll(mention.key, `@${mention.name}`) : result),
    text,
  )
}

function parseCreateTime(value: string): string {
  const time = /^\d+$/.test(value) ? Number(value) : Date.parse(value)
  return Number.isFinite(time) ? new Date(time).toISOString() : new Date().toISOString()
}

export function feishuThreadKey(chatId: string, rootId: string | undefined, messageId: string): string {
  return `${chatId}:${rootId ?? messageId}`
}

export function parseFeishuEventLine(
  line: string,
  connectorId: string,
  appId: string,
  botOpenId: string,
): IncomingFeishuMessage | undefined {
  let raw: unknown
  try {
    raw = JSON.parse(line)
  } catch {
    return undefined
  }
  const parsed = RawEventSchema.safeParse(raw)
  if (!parsed.success) return undefined
  const event = parsed.data
  if (event.sender_id === botOpenId || event.sender_id === appId) return undefined

  const mentionedBot = event.mentions.some(mention => mention.id === botOpenId || mention.id === appId)
  const text = replaceMentionKeys(event.content, event.mentions).trim()

  return {
    connectorId,
    appId,
    botOpenId,
    messageId: event.message_id,
    chatId: event.chat_id,
    chatType: event.chat_type,
    senderOpenId: event.sender_id,
    senderType: event.sender_type,
    text,
    mentionedBot,
    ...(event.root_id ? { rootId: event.root_id } : {}),
    ...(event.parent_id ?? event.reply_to ? { parentId: event.parent_id ?? event.reply_to } : {}),
    ...(event.thread_id ? { threadId: event.thread_id } : {}),
    createTime: parseCreateTime(event.create_time),
  }
}
