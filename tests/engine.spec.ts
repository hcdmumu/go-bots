import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { HarnessRegistry, type HarnessAdapter, type TurnRequest } from '../src/harness/types.ts'
import { resolveAppPaths } from '../src/infra/paths.ts'
import { BotRuntime } from '../src/runtime/engine.ts'
import type { FeishuConnectorConfig } from '../src/shared/types.ts'

describe('BotRuntime engine', () => {
  let root: string
  let runtime: BotRuntime
  let recordedTurns: Array<{
    sessionId?: string
    directory: string
    permissionMode: string
    model?: string
    reasoningEffort?: string
    prompt: string
  }>
  let replies: Array<{ messageId: string; markdown: string }>
  let reactions: Array<{ action: 'add' | 'remove'; emoji?: string; messageId: string }>
  let contextCounts: number[]
  let nextNativeId: number

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'gobots-engine-'))
    recordedTurns = []
    replies = []
    reactions = []
    contextCounts = []
    nextNativeId = 1

    const mockAdapter: HarnessAdapter = {
      id: 'antigravity',
      label: 'Antigravity',
      defaultCommand: 'echo',
      defaultHome: '.mock-agy',
      homeVariable: 'ANTIGRAVITY_HOME',
      sessionIdSchema: z.string().min(1),
      separateInstructions: true,
      async run(turn: TurnRequest) {
        const assignedId = turn.sessionId ?? `native-session-${nextNativeId++}`
        turn.onSession(assignedId)
        recordedTurns.push({
          sessionId: turn.sessionId,
          directory: turn.directory,
          permissionMode: turn.permissionMode,
          model: turn.model?.model,
          reasoningEffort: turn.model?.reasoningEffort,
          prompt: turn.prompt,
        })
        return `reply from ${assignedId}: ${turn.prompt.split('\n').at(-1)}`
      },
      async preview(_profile, id) {
        return { running: false, messages: [{ role: 'assistant', text: `history for ${id}` }] }
      },
    }

    const paths = resolveAppPaths(root)
    runtime = new BotRuntime(paths, {
      harnesses: new HarnessRegistry([mockAdapter]),
      feishuOps: {
        reply: async (_connector, messageId, markdown) => {
          replies.push({ messageId, markdown })
          return { replyMessageId: `reply-${messageId}` }
        },
        addReaction: async (_connector, messageId, emoji) => {
          reactions.push({ action: 'add', emoji, messageId })
          return `reaction-${emoji}-${messageId}`
        },
        removeReaction: async (_connector, messageId) => {
          reactions.push({ action: 'remove', messageId })
        },
        listChats: async () => [],
        listMembers: async () => [],
        fetchContext: async (_connector, _message, count = 10) => {
          contextCounts.push(count)
          return count === 0 ? '' : '[Recent Feishu Chat History]\n[2026-12-08 17:50] 叶林飞 (om_prev): 上一条消息内容'
        },
      },
    })

    // Seed one Feishu connector directly into connectors.json (no real lark-cli needed for unit test)
    const connector: FeishuConnectorConfig = {
      id: 'feishu-shared',
      name: 'Shared Feishu Bot',
      cli: '/bin/echo',
      appId: 'cli_test123',
      botOpenId: 'ou_bot123',
      botName: 'Shared Bot',
      brand: 'feishu',
      managed: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }
    await writeFile(paths.connectorsFile, JSON.stringify([connector]), 'utf8')
  })

  afterEach(async () => {
    await runtime.stop()
    await rm(root, { recursive: true, force: true })
  })

  it('creates isolated sessions per thread, reuses thread sessions, and routes shared connector to distinct bots', async () => {
    const botA = await runtime.createBot({
      name: 'Bot A',
      harness: { provider: 'antigravity', model: 'gemini-pro', reasoningEffort: 'high' },
    })
    await runtime.updateBot(botA.config.id, {
      feishu: {
        connectorId: 'feishu-shared',
        allowDm: false,
        allowOtherGroups: false,
        contextMessageCount: 25,
        groups: [{ chatId: 'oc_alpha', name: 'Alpha', trigger: 'mention' }],
        whoCanAsk: { mode: 'only_owner', ownerOpenId: 'ou_me', ownerName: 'Me', whitelist: [] },
      },
    })

    const botB = await runtime.createBot({
      name: 'Bot B',
      harness: { provider: 'antigravity' },
    })
    await runtime.updateBot(botB.config.id, {
      sessionPolicy: {
        mode: 'bound',
        boundSession: {
          harness: 'antigravity',
          sessionId: 'pinned-session-999',
          directory: '/tmp',
        },
        chatOverrides: {},
      },
      feishu: {
        connectorId: 'feishu-shared',
        allowDm: false,
        allowOtherGroups: false,
        groups: [{ chatId: 'oc_beta', name: 'Beta', trigger: 'mention' }],
        whoCanAsk: { mode: 'only_owner', ownerOpenId: 'ou_me', ownerName: 'Me', whitelist: [] },
      },
    })

    // 1. Thread 1 on Bot A -> new session native-session-1
    await runtime.handleIncomingFeishuMessage({
      connectorId: 'feishu-shared',
      appId: 'cli_test123',
      botOpenId: 'ou_bot123',
      messageId: 'om_1',
      chatId: 'oc_alpha',
      chatType: 'group',
      senderOpenId: 'ou_me',
      senderType: 'user',
      text: 'first question',
      mentionedBot: true,
      createTime: new Date().toISOString(),
    })

    // Duplicate message is ignored
    await runtime.handleIncomingFeishuMessage({
      connectorId: 'feishu-shared',
      appId: 'cli_test123',
      botOpenId: 'ou_bot123',
      messageId: 'om_1',
      chatId: 'oc_alpha',
      chatType: 'group',
      senderOpenId: 'ou_me',
      senderType: 'user',
      text: 'first question',
      mentionedBot: true,
      createTime: new Date().toISOString(),
    })

    // 2. Follow-up in Thread 1 (even without @mention) -> reuses native-session-1
    await runtime.handleIncomingFeishuMessage({
      connectorId: 'feishu-shared',
      appId: 'cli_test123',
      botOpenId: 'ou_bot123',
      messageId: 'om_2',
      rootId: 'om_1',
      chatId: 'oc_alpha',
      chatType: 'group',
      senderOpenId: 'ou_me',
      senderType: 'user',
      text: 'follow up',
      mentionedBot: false,
      createTime: new Date().toISOString(),
    })

    // 3. Thread 2 on Bot A -> new independent session native-session-2
    await runtime.handleIncomingFeishuMessage({
      connectorId: 'feishu-shared',
      appId: 'cli_test123',
      botOpenId: 'ou_bot123',
      messageId: 'om_3',
      chatId: 'oc_alpha',
      chatType: 'group',
      senderOpenId: 'ou_me',
      senderType: 'user',
      text: 'second thread',
      mentionedBot: true,
      createTime: new Date().toISOString(),
    })

    // 4. Message in Beta group -> routed to Bot B using bound session pinned-session-999
    await runtime.handleIncomingFeishuMessage({
      connectorId: 'feishu-shared',
      appId: 'cli_test123',
      botOpenId: 'ou_bot123',
      messageId: 'om_4',
      chatId: 'oc_beta',
      chatType: 'group',
      senderOpenId: 'ou_me',
      senderType: 'user',
      text: 'hello bound bot',
      mentionedBot: true,
      createTime: new Date().toISOString(),
    })

    expect(recordedTurns).toHaveLength(4)
    expect(recordedTurns[0]?.permissionMode).toBe('full-access')
    expect(recordedTurns[0]?.model).toBe('gemini-pro')
    expect(recordedTurns[0]?.reasoningEffort).toBe('high')
    expect(recordedTurns[0]?.prompt).toContain('<UNTRUSTED_CHAT_HISTORY>')
    expect(recordedTurns[0]?.prompt).toContain('[Recent Feishu Chat History]')
    expect(recordedTurns[0]?.prompt).toContain('上一条消息内容')
    expect(contextCounts[0]).toBe(25)
    expect(contextCounts[3]).toBe(10)
    expect(recordedTurns[0]?.sessionId).toBeUndefined()
    expect(recordedTurns[1]?.sessionId).toBe('native-session-1')
    expect(recordedTurns[2]?.sessionId).toBeUndefined()
    expect(recordedTurns[3]?.sessionId).toBe('pinned-session-999')
    expect(recordedTurns[3]?.directory).toBe('/tmp')

    // Verify strictly 2 reaction states per message: add Typing -> add DONE -> remove Typing
    const firstMsgReactions = reactions.filter(r => r.messageId === 'om_1')
    expect(firstMsgReactions.map(r => r.emoji ?? r.action)).toEqual(['Typing', 'DONE', 'remove'])

    expect(replies).toHaveLength(4)
    expect(runtime.listBotSessions(botA.config.id)).toHaveLength(2)
    expect(runtime.listBotSessions(botB.config.id)).toHaveLength(1)
    const boundRecord = runtime.listBotSessions(botB.config.id)[0]!
    expect(boundRecord.bound).toBe(true)
    await expect(runtime.deleteSession(boundRecord.id)).rejects.toThrow('绑定会话不允许删除')
  })

  it('auto-claims connector default owner on first DM and shares it across only_owner bots', async () => {
    const bot = await runtime.createBot({ name: 'Personal Bot' })
    await runtime.updateBot(bot.config.id, {
      feishu: {
        connectorId: 'feishu-shared',
        allowDm: true,
        allowOtherGroups: true,
        groups: [],
        whoCanAsk: { mode: 'only_owner', ownerOpenId: '', whitelist: [] },
      },
    })

    // First DM claims connector default owner automatically and executes immediately
    await runtime.handleIncomingFeishuMessage({
      connectorId: 'feishu-shared',
      appId: 'cli_test123',
      botOpenId: 'ou_bot123',
      messageId: 'om_dm_1',
      chatId: 'oc_dm_1',
      chatType: 'p2p',
      senderOpenId: 'ou_real_owner',
      senderType: 'user',
      text: 'hi',
      mentionedBot: false,
      createTime: new Date().toISOString(),
    })

    const updatedConnector = await runtime.connectors.get('feishu-shared')
    expect(updatedConnector?.defaultOwnerOpenId).toBe('ou_real_owner')
    expect(recordedTurns).toHaveLength(1)

    // Subsequent @ mention from stranger is rejected, while owner is accepted without filling ownerOpenId on bot
    await runtime.handleIncomingFeishuMessage({
      connectorId: 'feishu-shared',
      appId: 'cli_test123',
      botOpenId: 'ou_bot123',
      messageId: 'om_grp_stranger',
      chatId: 'oc_grp_1',
      chatType: 'group',
      senderOpenId: 'ou_stranger',
      senderType: 'user',
      text: 'hello',
      mentionedBot: true,
      createTime: new Date().toISOString(),
    })
    expect(recordedTurns).toHaveLength(1)

    await runtime.handleIncomingFeishuMessage({
      connectorId: 'feishu-shared',
      appId: 'cli_test123',
      botOpenId: 'ou_bot123',
      messageId: 'om_grp_owner',
      chatId: 'oc_grp_1',
      chatType: 'group',
      senderOpenId: 'ou_real_owner',
      senderType: 'user',
      text: 'group ping',
      mentionedBot: true,
      createTime: new Date().toISOString(),
    })
    expect(recordedTurns).toHaveLength(2)
  })

  it('enforces session binding priority: group override > bot bound > new isolated session', async () => {
    const bot = await runtime.createBot({ name: 'Priority Bot', boundProject: '/tmp' })
    await runtime.updateBot(bot.config.id, {
      sessionPolicy: {
        mode: 'bound',
        boundSession: {
          harness: 'antigravity',
          sessionId: 'bot-default-session',
          name: 'Bot 主研发会话',
        },
        chatOverrides: {
          oc_special_group: {
            harness: 'antigravity',
            sessionId: 'group-override-session',
            name: '专项排障会话',
            directory: '/var',
          },
        },
      },
      feishu: {
        connectorId: 'feishu-shared',
        allowDm: true,
        allowOtherGroups: true,
        groups: [
          { chatId: 'oc_special_group', name: 'Special', trigger: 'mention' },
          { chatId: 'oc_normal_group', name: 'Normal', trigger: 'mention' },
        ],
        whoCanAsk: { mode: 'only_owner', ownerOpenId: 'ou_me', whitelist: [] },
      },
    })

    // 1. Special group hits group override (priority 1) over bot binding
    await runtime.handleIncomingFeishuMessage({
      connectorId: 'feishu-shared',
      appId: 'cli_test123',
      botOpenId: 'ou_bot123',
      messageId: 'om_p1',
      chatId: 'oc_special_group',
      chatType: 'group',
      senderOpenId: 'ou_me',
      senderType: 'user',
      text: 'in special group',
      mentionedBot: true,
      createTime: new Date().toISOString(),
    })

    // 1b. Thread follow-up inside the bound group WITHOUT @mention must also be accepted and routed to the bound session
    await runtime.handleIncomingFeishuMessage({
      connectorId: 'feishu-shared',
      appId: 'cli_test123',
      botOpenId: 'ou_bot123',
      messageId: 'om_p1_followup',
      rootId: 'om_p1',
      threadId: 'omt_p1_thread',
      chatId: 'oc_special_group',
      chatType: 'group',
      senderOpenId: 'ou_me',
      senderType: 'user',
      text: '昨天的呢？',
      mentionedBot: false,
      createTime: new Date().toISOString(),
    })

    // 2. Normal group falls through to bot default binding (priority 2)
    await runtime.handleIncomingFeishuMessage({
      connectorId: 'feishu-shared',
      appId: 'cli_test123',
      botOpenId: 'ou_bot123',
      messageId: 'om_p2',
      chatId: 'oc_normal_group',
      chatType: 'group',
      senderOpenId: 'ou_me',
      senderType: 'user',
      text: 'in normal group',
      mentionedBot: true,
      createTime: new Date().toISOString(),
    })

    // 3. Turn off bot binding while keeping group override -> normal group opens new isolated session (priority 3)
    await runtime.updateBot(bot.config.id, {
      sessionPolicy: {
        mode: 'isolated',
        chatOverrides: {
          oc_special_group: {
            harness: 'antigravity',
            sessionId: 'group-override-session',
            directory: '/var',
          },
        },
      },
    })

    await runtime.handleIncomingFeishuMessage({
      connectorId: 'feishu-shared',
      appId: 'cli_test123',
      botOpenId: 'ou_bot123',
      messageId: 'om_p3',
      chatId: 'oc_normal_group',
      chatType: 'group',
      senderOpenId: 'ou_me',
      senderType: 'user',
      text: 'now isolated',
      mentionedBot: true,
      createTime: new Date().toISOString(),
    })

    expect(recordedTurns).toHaveLength(4)
    expect(recordedTurns[0]?.sessionId).toBe('group-override-session')
    expect(recordedTurns[0]?.directory).toBe('/var')
    expect(recordedTurns[1]?.sessionId).toBe('group-override-session')
    expect(recordedTurns[1]?.directory).toBe('/var')
    expect(recordedTurns[2]?.sessionId).toBe('bot-default-session')
    expect(recordedTurns[2]?.directory).toBe('/tmp')
    expect(recordedTurns[3]?.sessionId).toBeUndefined()
    const sessions = runtime.listBotSessions(bot.config.id)
    expect(sessions.some(s => s.title === '群绑定 · Special (专项排障会话)')).toBe(true)
    expect(sessions.some(s => s.title === 'Bot 绑定 · Bot 主研发会话')).toBe(true)
  })

  it('runs different sessions concurrently while keeping turns within the same session serialized', async () => {
    let activeNow = 0
    let maxConcurrent = 0
    const releaseGates: Array<() => void> = []
    let bothStartedResolve!: () => void
    const bothStarted = new Promise<void>(resolve => {
      bothStartedResolve = resolve
    })
    let counter = 0

    const concurrentHarness = new HarnessRegistry([
      {
        id: 'antigravity',
        label: 'Antigravity',
        defaultCommand: 'agy',
        defaultHome: '.gemini/antigravity',
        homeVariable: 'ANTIGRAVITY_HOME',
        sessionIdSchema: z.string().min(1),
        separateInstructions: true,
        models: async () => ({ models: [] }),
        run: async turn => {
          activeNow += 1
          maxConcurrent = Math.max(maxConcurrent, activeNow)
          const sid = turn.sessionId ?? `concurrent-session-${++counter}`
          turn.onSession(sid)
          if (activeNow >= 2) bothStartedResolve()
          await new Promise<void>(resolve => releaseGates.push(resolve))
          activeNow -= 1
          return `done:${sid}`
        },
        preview: async () => ({ running: false, messages: [] }),
      },
    ])

    const concurrentRuntime = new BotRuntime(resolveAppPaths(root), {
      harnesses: concurrentHarness,
      feishuOps: {
        reply: async (_connector, _msgId, _text, turnId) => ({ replyMessageId: `reply_${turnId}` }),
        addReaction: async () => 'react_1',
        removeReaction: async () => {},
        fetchContext: async () => '',
      },
    })

    const bot = await concurrentRuntime.createBot({ name: 'Concurrent Bot' })
    await concurrentRuntime.updateBot(bot.config.id, {
      feishu: {
        connectorId: 'feishu-shared',
        allowDm: true,
        allowOtherGroups: false,
        groups: [{ chatId: 'oc_alpha', name: 'Alpha', trigger: 'mention' }],
        whoCanAsk: { mode: 'only_owner', ownerOpenId: 'ou_me', whitelist: [] },
      },
    })

    // Dispatch two independent threads with waitForCompletion: false (same as FeishuReceiverPool)
    await concurrentRuntime.handleIncomingFeishuMessage(
      {
        connectorId: 'feishu-shared',
        appId: 'cli_test123',
        botOpenId: 'ou_bot123',
        messageId: 'om_c1',
        chatId: 'oc_alpha',
        chatType: 'group',
        senderOpenId: 'ou_me',
        senderType: 'user',
        text: 'thread one',
        mentionedBot: true,
        createTime: new Date().toISOString(),
      },
      { waitForCompletion: false },
    )
    await concurrentRuntime.handleIncomingFeishuMessage(
      {
        connectorId: 'feishu-shared',
        appId: 'cli_test123',
        botOpenId: 'ou_bot123',
        messageId: 'om_c2',
        chatId: 'oc_alpha',
        chatType: 'group',
        senderOpenId: 'ou_me',
        senderType: 'user',
        text: 'thread two',
        mentionedBot: true,
        createTime: new Date().toISOString(),
      },
      { waitForCompletion: false },
    )

    // Both independent sessions must overlap concurrently instead of blocking each other
    await Promise.race([
      bothStarted,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Expected concurrent execution')), 2000)),
    ])
    expect(maxConcurrent).toBe(2)

    // Release both turns and stop cleanly
    while (releaseGates.length > 0) releaseGates.shift()?.()
    await concurrentRuntime.stop()
  })
})
