import { describe, expect, it } from 'vitest'
import { detectScopeOverlaps, evaluateScope, type IncomingFeishuMessage } from '../src/bot/scope.ts'
import { BotConfigSchema, type BotConfig } from '../src/shared/types.ts'

function makeBot(overrides: Partial<Omit<BotConfig, 'feishu'>> & { feishu?: Partial<BotConfig['feishu']> } = {}): BotConfig {
  const now = new Date().toISOString()
  return BotConfigSchema.parse({
    id: overrides.id ?? 'bot-1',
    slug: overrides.slug ?? 'bot-1',
    name: overrides.name ?? 'Bot One',
    active: overrides.active ?? true,
    feishu: {
      connectorId: 'feishu-main',
      allowDm: true,
      allowOtherGroups: false,
      groups: [{ chatId: 'oc_group_a', name: 'Group A', trigger: 'mention' }],
      whoCanAsk: {
        mode: 'only_owner',
        ownerOpenId: 'ou_owner',
        whitelist: [],
      },
      ...overrides.feishu,
    },
    createdAt: now,
    updatedAt: now,
    ...overrides,
  })
}

function makeMessage(overrides: Partial<IncomingFeishuMessage> = {}): IncomingFeishuMessage {
  return {
    connectorId: 'feishu-main',
    appId: 'cli_app1',
    botOpenId: 'ou_bot1',
    messageId: 'om_msg1',
    chatId: 'oc_group_a',
    chatType: 'group',
    senderOpenId: 'ou_owner',
    senderType: 'user',
    text: 'hello',
    mentionedBot: true,
    createTime: new Date().toISOString(),
    ...overrides,
  }
}

describe('scope evaluation', () => {
  it('enforces active toggle, owner-only default, whitelist, and group mention rules', () => {
    const bot = makeBot()

    // Owner @ mention in allowed group passes
    expect(evaluateScope(bot, makeMessage(), false).accepted).toBe(true)

    // Stranger rejected when mode=only_owner
    expect(evaluateScope(bot, makeMessage({ senderOpenId: 'ou_stranger' }), false)).toEqual({
      accepted: false,
      reason: 'user_not_allowed',
    })

    // Non-mention in mention-only group rejected for new thread, accepted for known thread follow-up
    expect(evaluateScope(bot, makeMessage({ mentionedBot: false }), false).accepted).toBe(false)
    expect(evaluateScope(bot, makeMessage({ mentionedBot: false }), true).accepted).toBe(true)

    // Paused bot ignores everything
    const paused = makeBot({ active: false })
    expect(evaluateScope(paused, makeMessage(), false)).toEqual({
      accepted: false,
      reason: 'bot_paused',
    })

    // Whitelist allows listed user
    const whitelisted = makeBot({
      feishu: {
        connectorId: 'feishu-main',
        allowDm: true,
        allowOtherGroups: false,
        groups: [{ chatId: 'oc_group_a', trigger: 'mention' }],
        whoCanAsk: {
          mode: 'whitelist',
          ownerOpenId: 'ou_owner',
          whitelist: [{ openId: 'ou_friend', name: 'Alice' }],
        },
      },
    })
    expect(evaluateScope(whitelisted, makeMessage({ senderOpenId: 'ou_friend' }), false).accepted).toBe(true)
    expect(evaluateScope(whitelisted, makeMessage({ senderOpenId: 'ou_other' }), false).accepted).toBe(false)
  })

  it('detects scope overlaps when two active bots share one Feishu connector', () => {
    const botA = makeBot({
      id: 'a',
      slug: 'a',
      name: 'Bot A',
      feishu: {
        connectorId: 'feishu-main',
        allowDm: true,
        allowOtherGroups: false,
        groups: [{ chatId: 'oc_1', name: 'Dev', trigger: 'mention' }],
        whoCanAsk: { mode: 'only_owner', ownerOpenId: 'ou_me', whitelist: [] },
      },
    })
    const botB = makeBot({
      id: 'b',
      slug: 'b',
      name: 'Bot B',
      feishu: {
        connectorId: 'feishu-main',
        allowDm: false,
        allowOtherGroups: false,
        groups: [{ chatId: 'oc_1', name: 'Dev', trigger: 'mention' }],
        whoCanAsk: { mode: 'only_owner', ownerOpenId: 'ou_me', whitelist: [] },
      },
    })
    const botC = makeBot({
      id: 'c',
      slug: 'c',
      name: 'Bot C',
      feishu: {
        connectorId: 'feishu-main',
        allowDm: false,
        allowOtherGroups: false,
        groups: [{ chatId: 'oc_2', name: 'Ops', trigger: 'mention' }],
        whoCanAsk: { mode: 'only_owner', ownerOpenId: 'ou_me', whitelist: [] },
      },
    })

    const overlaps = detectScopeOverlaps([botA, botB, botC])
    expect(overlaps).toHaveLength(1)
    expect(overlaps[0]?.botIds).toEqual(['a', 'b'])
    expect(overlaps[0]?.scope).toBe('oc_1')
  })
})
