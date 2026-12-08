import type { BotConfig, ScopeOverlapWarning } from '../shared/types.ts'

export interface IncomingFeishuMessage {
  connectorId: string
  appId: string
  botOpenId: string
  messageId: string
  chatId: string
  chatType: 'p2p' | 'group'
  senderOpenId: string
  senderType: 'user' | 'bot'
  senderName?: string
  text: string
  mentionedBot: boolean
  rootId?: string
  parentId?: string
  threadId?: string
  createTime: string
}

export interface ScopeDecision {
  accepted: boolean
  reason: string
}

export function effectiveOwnerOpenId(bot: BotConfig, connectorDefaultOwnerId?: string): string {
  return bot.feishu.whoCanAsk.ownerOpenId.trim() || connectorDefaultOwnerId?.trim() || ''
}

export function isUserAllowed(bot: BotConfig, senderOpenId: string, connectorDefaultOwnerId?: string): boolean {
  const { mode, whitelist } = bot.feishu.whoCanAsk
  if (mode === 'anyone') return true
  const ownerId = effectiveOwnerOpenId(bot, connectorDefaultOwnerId)
  if (ownerId && senderOpenId === ownerId) return true
  if (mode === 'whitelist') {
    return whitelist.some(user => user.openId === senderOpenId)
  }
  return false
}

export function evaluateScope(
  bot: BotConfig,
  message: IncomingFeishuMessage,
  isKnownThreadFollowUp: boolean,
  connectorDefaultOwnerId?: string,
): ScopeDecision {
  if (!bot.active) {
    return { accepted: false, reason: 'bot_paused' }
  }
  if (!bot.feishu.connectorId || bot.feishu.connectorId !== message.connectorId) {
    return { accepted: false, reason: 'connector_mismatch' }
  }
  if (message.senderType !== 'user') {
    return { accepted: false, reason: 'non_user_sender' }
  }
  if (message.senderOpenId === message.botOpenId || message.senderOpenId === message.appId) {
    return { accepted: false, reason: 'self_message' }
  }
  if (!isUserAllowed(bot, message.senderOpenId, connectorDefaultOwnerId)) {
    return { accepted: false, reason: 'user_not_allowed' }
  }

  if (message.chatType === 'p2p') {
    return bot.feishu.allowDm
      ? { accepted: true, reason: 'dm_allowed' }
      : { accepted: false, reason: 'dm_disabled' }
  }

  const groupRule = bot.feishu.groups.find(group => group.chatId === message.chatId)
  if (groupRule) {
    if (groupRule.trigger === 'all') {
      return { accepted: true, reason: 'group_all_messages' }
    }
    if (message.mentionedBot) {
      return { accepted: true, reason: 'group_mention' }
    }
    if (isKnownThreadFollowUp) {
      return { accepted: true, reason: 'thread_follow_up' }
    }
    return { accepted: false, reason: 'group_requires_mention' }
  }

  if (bot.feishu.allowOtherGroups) {
    if (message.mentionedBot) {
      return { accepted: true, reason: 'other_group_mention' }
    }
    if (isKnownThreadFollowUp) {
      return { accepted: true, reason: 'other_group_thread_follow_up' }
    }
    return { accepted: false, reason: 'other_group_requires_mention' }
  }

  return { accepted: false, reason: 'group_not_in_scope' }
}

function usersCanOverlap(a: BotConfig, b: BotConfig): boolean {
  const modeA = a.feishu.whoCanAsk.mode
  const modeB = b.feishu.whoCanAsk.mode
  if (modeA === 'anyone' || modeB === 'anyone') return true
  const setA = new Set<string>()
  if (a.feishu.whoCanAsk.ownerOpenId) setA.add(a.feishu.whoCanAsk.ownerOpenId)
  if (modeA === 'whitelist') {
    for (const u of a.feishu.whoCanAsk.whitelist) setA.add(u.openId)
  }
  const setB = new Set<string>()
  if (b.feishu.whoCanAsk.ownerOpenId) setB.add(b.feishu.whoCanAsk.ownerOpenId)
  if (modeB === 'whitelist') {
    for (const u of b.feishu.whoCanAsk.whitelist) setB.add(u.openId)
  }
  if (setA.size === 0 || setB.size === 0) return false
  for (const id of setA) {
    if (setB.has(id)) return true
  }
  return false
}

/** Detects scope overlaps between active bots sharing the same Feishu connector. */
export function detectScopeOverlaps(bots: readonly BotConfig[]): ScopeOverlapWarning[] {
  const activeBots = bots.filter(bot => bot.active && bot.feishu.connectorId)
  const warnings: ScopeOverlapWarning[] = []

  for (let i = 0; i < activeBots.length; i++) {
    for (let j = i + 1; j < activeBots.length; j++) {
      const a = activeBots[i]!
      const b = activeBots[j]!
      if (a.feishu.connectorId !== b.feishu.connectorId) continue
      if (!usersCanOverlap(a, b)) continue

      const connectorId = a.feishu.connectorId!
      if (a.feishu.allowDm && b.feishu.allowDm) {
        warnings.push({
          connectorId,
          botIds: [a.id, b.id],
          botNames: [a.name, b.name],
          scope: 'dm',
          detail: `${a.name} 和 ${b.name} 共享同一个飞书机器人，且都开启了重叠用户的私聊接收。`,
        })
      }

      if (a.feishu.allowOtherGroups && b.feishu.allowOtherGroups) {
        warnings.push({
          connectorId,
          botIds: [a.id, b.id],
          botNames: [a.name, b.name],
          scope: 'other_groups',
          detail: `${a.name} 和 ${b.name} 共享同一个飞书机器人，且都开启了“其他群 @ 接收”。`,
        })
      }

      const bGroups = new Map(b.feishu.groups.map(group => [group.chatId, group]))
      for (const group of a.feishu.groups) {
        if (bGroups.has(group.chatId) || b.feishu.allowOtherGroups) {
          warnings.push({
            connectorId,
            botIds: [a.id, b.id],
            botNames: [a.name, b.name],
            scope: group.chatId,
            detail: `${a.name} 和 ${b.name} 在群 ${group.name || group.chatId} 的接收范围重叠。`,
          })
        }
      }
      for (const group of b.feishu.groups) {
        if (!a.feishu.groups.some(item => item.chatId === group.chatId) && a.feishu.allowOtherGroups) {
          warnings.push({
            connectorId,
            botIds: [a.id, b.id],
            botNames: [a.name, b.name],
            scope: group.chatId,
            detail: `${a.name} 和 ${b.name} 在群 ${group.name || group.chatId} 的接收范围重叠。`,
          })
        }
      }
    }
  }
  return warnings
}
