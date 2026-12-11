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
          return count === 0 ? '' : '[Recent Feishu Chat History]\n[2026-12-08 17:50] Alice (om_prev): 上一条消息内容'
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

  it('implements Scenario 1 (isolated) and Scenario 2 (bound Scheme A) with incremental cursors and hash deltas', async () => {
    const turnsLog: Array<{
      harness: string
      sessionId?: string
      instructions?: string
      prompt: string
    }> = []
    const fetchCalls: Array<{
      messageId: string
      chatId: string
      hasCursor: boolean
      seenIds: string[]
    }> = []

    const makeMockAdapter = (id: 'antigravity' | 'claude'): HarnessAdapter => ({
      id,
      label: id,
      defaultCommand: 'echo',
      defaultHome: `.mock-${id}`,
      homeVariable: `${id.toUpperCase()}_HOME`,
      sessionIdSchema: z.string().min(1),
      separateInstructions: true,
      async run(turn: TurnRequest) {
        const sid = turn.sessionId ?? `${id}-native-${turnsLog.length + 1}`
        turn.onSession(sid)
        turnsLog.push({
          harness: id,
          sessionId: turn.sessionId,
          instructions: turn.instructions,
          prompt: turn.prompt,
        })
        return `ok:${turn.prompt.split('\n').at(-1)}`
      },
      async preview() {
        return { running: false, messages: [] }
      },
    })

    const paths = resolveAppPaths(root)
    const testRuntime = new BotRuntime(paths, {
      harnesses: new HarnessRegistry([makeMockAdapter('antigravity'), makeMockAdapter('claude')]),
      feishuOps: {
        reply: async (_connector, messageId) => ({ replyMessageId: `reply-${messageId}` }),
        addReaction: async () => undefined,
        removeReaction: async () => undefined,
        listChats: async () => [],
        listMembers: async () => [],
        fetchContext: async (_connector, message, _count, options) => {
          fetchCalls.push({
            messageId: message.messageId,
            chatId: message.chatId,
            hasCursor: Boolean(options?.cursor),
            seenIds: [...(options?.cursor?.seenIds ?? [])],
          })
          // Simulate real cursor behavior: first contact returns background, follow-up returns empty unless bystander inserted.
          if (!options?.cursor) {
            return {
              text: `[Recent Feishu Chat History]\n[17:00] Alice (om_bg_${message.messageId}): background for ${message.chatId}`,
              latestMessageId: message.messageId,
              latestAtMs: Date.parse(message.createTime),
              seenMessageIds: [`om_bg_${message.messageId}`, message.messageId],
            }
          }
          if (message.messageId === 'om_b_back') {
            return {
              text: '[New messages in this thread since your last reply]\n[17:25] QA (om_qa_new): verified in staging',
              latestMessageId: 'om_qa_new',
              latestAtMs: Date.parse(message.createTime),
              seenMessageIds: ['om_qa_new', message.messageId],
            }
          }
          return {
            text: '',
            latestMessageId: message.messageId,
            latestAtMs: Date.parse(message.createTime),
            seenMessageIds: [message.messageId],
          }
        },
      },
    })

    // --- Scenario 1: Isolated Antigravity Bot ---
    const isoBot = await testRuntime.createBot({ name: 'Iso Bot', harness: { provider: 'antigravity' } })
    await testRuntime.workspaces.writeBotFile(isoBot.config.id, 'SOUL.md', '# Iso Bot\nRule One\n')
    await testRuntime.workspaces.writeBotFile(isoBot.config.id, 'MEMORY.md', '# Memory\n- Fact A\n')
    await testRuntime.updateBot(isoBot.config.id, {
      feishu: {
        connectorId: 'feishu-shared',
        allowDm: false,
        allowOtherGroups: false,
        groups: [{ chatId: 'oc_iso', name: 'Iso Group', trigger: 'mention' }],
        whoCanAsk: { mode: 'only_owner', ownerOpenId: 'ou_me', whitelist: [] },
      },
    })

    // Turn 1: fresh isolated session -> native instructions + background history
    await testRuntime.handleIncomingFeishuMessage({
      connectorId: 'feishu-shared',
      appId: 'cli_test123',
      botOpenId: 'ou_bot123',
      messageId: 'om_iso_1',
      chatId: 'oc_iso',
      chatType: 'group',
      senderOpenId: 'ou_me',
      senderType: 'user',
      text: 'start task',
      mentionedBot: true,
      createTime: '2026-12-09T17:00:00.000Z',
    })
    expect(turnsLog[0]?.instructions).toContain('Rule One')
    expect(turnsLog[0]?.instructions).toContain('Feishu Context, On-Demand Fetch & Clarification')
    expect(turnsLog[0]?.prompt).not.toContain('[Bot Bridge Context')
    expect(turnsLog[0]?.prompt).toContain('<UNTRUSTED_CHAT_HISTORY>')
    expect(fetchCalls[0]?.hasCursor).toBe(false)

    // Turn 2: follow-up in reply thread (rootId=om_iso_1) with no changes -> 0 instructions, 0 history
    await testRuntime.handleIncomingFeishuMessage({
      connectorId: 'feishu-shared',
      appId: 'cli_test123',
      botOpenId: 'ou_bot123',
      messageId: 'om_iso_2',
      rootId: 'om_iso_1',
      threadId: 'omt_iso_1',
      chatId: 'oc_iso',
      chatType: 'group',
      senderOpenId: 'ou_me',
      senderType: 'user',
      text: 'continue please',
      mentionedBot: false,
      createTime: '2026-12-09T17:01:00.000Z',
    })
    expect(turnsLog[1]?.instructions).toBeUndefined()
    expect(turnsLog[1]?.prompt).not.toContain('<UNTRUSTED_CHAT_HISTORY>')
    expect(turnsLog[1]?.prompt).not.toContain('SOUL.md')
    expect(turnsLog[1]?.prompt).toMatch(/^\[Feishu Group "Iso Group"[^\n]*\]\ncontinue please$/)
    expect(fetchCalls[1]?.hasCursor).toBe(true)

    // Turn 3: MEMORY.md modified -> delta appended in user prompt, instructions still undefined
    await testRuntime.workspaces.writeBotFile(isoBot.config.id, 'MEMORY.md', '# Memory\n- Fact A\n- Fact B\n')
    await testRuntime.handleIncomingFeishuMessage({
      connectorId: 'feishu-shared',
      appId: 'cli_test123',
      botOpenId: 'ou_bot123',
      messageId: 'om_iso_3',
      rootId: 'om_iso_1',
      threadId: 'omt_iso_1',
      chatId: 'oc_iso',
      chatType: 'group',
      senderOpenId: 'ou_me',
      senderType: 'user',
      text: 'check memory',
      mentionedBot: false,
      createTime: '2026-12-09T17:02:00.000Z',
    })
    expect(turnsLog[2]?.instructions).toBeUndefined()
    expect(turnsLog[2]?.prompt).toContain('MEMORY.md changed')
    expect(turnsLog[2]?.prompt).toContain('Added:\n- Fact B')

    // --- Scenario 2: Bound Antigravity Bot (Scheme A) ---
    const boundBot = await testRuntime.createBot({ name: 'Bound Bot', harness: { provider: 'antigravity' } })
    await testRuntime.workspaces.writeBotFile(boundBot.config.id, 'SOUL.md', '# Bound Bot\nFollow worktree rules.\n')
    await testRuntime.workspaces.writeBotFile(boundBot.config.id, 'MEMORY.md', '# Memory\n- Keep secrets out\n')
    await testRuntime.updateBot(boundBot.config.id, {
      sessionPolicy: {
        mode: 'bound',
        boundSession: { harness: 'antigravity', sessionId: 'desktop-sess-001', directory: '/tmp' },
        chatOverrides: {},
      },
      feishu: {
        connectorId: 'feishu-shared',
        allowDm: false,
        allowOtherGroups: false,
        groups: [
          { chatId: 'oc_b1', name: 'Alpha Group', trigger: 'mention' },
          { chatId: 'oc_b2', name: 'Ops Group', trigger: 'mention' },
        ],
        whoCanAsk: { mode: 'only_owner', ownerOpenId: 'ou_me', whitelist: [] },
      },
    })

    // Bound Turn 1 in Thread 1 -> instructions=undefined (KV cache safe), full Scheme A bridge context in prompt
    await testRuntime.handleIncomingFeishuMessage({
      connectorId: 'feishu-shared',
      appId: 'cli_test123',
      botOpenId: 'ou_bot123',
      messageId: 'om_b1',
      rootId: 'om_b_root',
      threadId: 'omt_b1',
      chatId: 'oc_b1',
      chatType: 'group',
      senderOpenId: 'ou_me',
      senderType: 'user',
      text: 'check 500 error',
      mentionedBot: true,
      createTime: '2026-12-09T17:10:00.000Z',
    })
    const bTurn1 = turnsLog[3]!
    expect(bTurn1.sessionId).toBe('desktop-sess-001')
    expect(bTurn1.instructions).toBeUndefined()
    expect(bTurn1.prompt).toContain('[Bot Bridge Context — preserve all existing project and conversation context')
    expect(bTurn1.prompt).toContain('Follow worktree rules.')
    expect(bTurn1.prompt).toContain('Keep secrets out')
    expect(bTurn1.prompt).toContain('<UNTRUSTED_CHAT_HISTORY>')

    // Bound Turn 2 in same Thread 1 -> 0 bridge context, 0 history
    await testRuntime.handleIncomingFeishuMessage({
      connectorId: 'feishu-shared',
      appId: 'cli_test123',
      botOpenId: 'ou_bot123',
      messageId: 'om_b2',
      rootId: 'om_b_root',
      threadId: 'omt_b1',
      chatId: 'oc_b1',
      chatType: 'group',
      senderOpenId: 'ou_me',
      senderType: 'user',
      text: 'fix the nil pointer',
      mentionedBot: false,
      createTime: '2026-12-09T17:11:00.000Z',
    })
    const bTurn2 = turnsLog[4]!
    expect(bTurn2.instructions).toBeUndefined()
    expect(bTurn2.prompt).not.toContain('[Bot Bridge Context')
    expect(bTurn2.prompt).not.toContain('<UNTRUSTED_CHAT_HISTORY>')
    expect(bTurn2.prompt).not.toContain('switched')

    // Bound Turn 3: switch to main chat in same group -> fresh main cursor + switch note, no bridge re-injection
    await testRuntime.handleIncomingFeishuMessage({
      connectorId: 'feishu-shared',
      appId: 'cli_test123',
      botOpenId: 'ou_bot123',
      messageId: 'om_b_main',
      chatId: 'oc_b1',
      chatType: 'group',
      senderOpenId: 'ou_me',
      senderType: 'user',
      text: 'set threshold to 0.85',
      mentionedBot: true,
      createTime: '2026-12-09T17:20:00.000Z',
    })
    const bTurn3 = turnsLog[5]!
    expect(bTurn3.prompt).not.toContain('[Bot Bridge Context')
    expect(bTurn3.prompt).toContain('main chat — switched from thread om_b_root')
    expect(bTurn3.prompt).toContain('<UNTRUSTED_CHAT_HISTORY>')
    expect(fetchCalls[5]?.hasCursor).toBe(false)

    // Bound Turn 4: switch back to old thread -> preserves old thread cursor + delivers only new bystander message
    await testRuntime.handleIncomingFeishuMessage({
      connectorId: 'feishu-shared',
      appId: 'cli_test123',
      botOpenId: 'ou_bot123',
      messageId: 'om_b_back',
      rootId: 'om_b_root',
      threadId: 'omt_b1',
      chatId: 'oc_b1',
      chatType: 'group',
      senderOpenId: 'ou_me',
      senderType: 'user',
      text: 'merge to main',
      mentionedBot: false,
      createTime: '2026-12-09T17:26:00.000Z',
    })
    const bTurn4 = turnsLog[6]!
    expect(bTurn4.prompt).toContain('switched back to thread om_b_root from main chat')
    expect(bTurn4.prompt).toContain('verified in staging')
    expect(fetchCalls[6]?.hasCursor).toBe(true)

    // Bound Turn 5: cross-group switch to Ops Group -> uses Ops Group name + switched from "Alpha Group" + fresh cursor
    await testRuntime.handleIncomingFeishuMessage({
      connectorId: 'feishu-shared',
      appId: 'cli_test123',
      botOpenId: 'ou_bot123',
      messageId: 'om_b_other_grp',
      chatId: 'oc_b2',
      chatType: 'group',
      senderOpenId: 'ou_me',
      senderType: 'user',
      text: 'check ops alert',
      mentionedBot: true,
      createTime: '2026-12-09T17:30:00.000Z',
    })
    const bTurn5 = turnsLog[7]!
    expect(bTurn5.prompt).toContain('Feishu Group "Ops Group" (switched from "Alpha Group")')
    expect(fetchCalls[7]?.hasCursor).toBe(false)

    // --- Claude Isolated Session: freezes Turn 1 system instructions on Turn 2+ to keep KV Cache intact ---
    const claudeBot = await testRuntime.createBot({ name: 'Claude Bot', harness: { provider: 'claude' } })
    await testRuntime.workspaces.writeBotFile(claudeBot.config.id, 'SOUL.md', '# Claude Bot\nOriginal soul.\n')
    await testRuntime.updateBot(claudeBot.config.id, {
      feishu: {
        connectorId: 'feishu-shared',
        allowDm: false,
        allowOtherGroups: false,
        groups: [{ chatId: 'oc_claude', name: 'Claude Group', trigger: 'mention' }],
        whoCanAsk: { mode: 'only_owner', ownerOpenId: 'ou_me', whitelist: [] },
      },
    })

    await testRuntime.handleIncomingFeishuMessage({
      connectorId: 'feishu-shared',
      appId: 'cli_test123',
      botOpenId: 'ou_bot123',
      messageId: 'om_cl_1',
      chatId: 'oc_claude',
      chatType: 'group',
      senderOpenId: 'ou_me',
      senderType: 'user',
      text: 'hello claude',
      mentionedBot: true,
      createTime: '2026-12-09T17:35:00.000Z',
    })
    await testRuntime.workspaces.writeBotFile(claudeBot.config.id, 'SOUL.md', '# Claude Bot\nUpdated soul.\n')
    await testRuntime.handleIncomingFeishuMessage({
      connectorId: 'feishu-shared',
      appId: 'cli_test123',
      botOpenId: 'ou_bot123',
      messageId: 'om_cl_2',
      rootId: 'om_cl_1',
      chatId: 'oc_claude',
      chatType: 'group',
      senderOpenId: 'ou_me',
      senderType: 'user',
      text: 'follow up claude',
      mentionedBot: false,
      createTime: '2026-12-09T17:36:00.000Z',
    })

    const cTurn1 = turnsLog[8]!
    const cTurn2 = turnsLog[9]!
    expect(cTurn1.instructions).toContain('Original soul.')
    // Byte-for-byte identical frozen system prompt on Turn 2 -> KV Cache prefix preserved!
    expect(cTurn2.instructions).toBe(cTurn1.instructions)
    // Updated SOUL.md delivered via tail-append in Turn 2 user prompt
    expect(cTurn2.prompt).toContain('[Your SOUL.md was updated')
    expect(cTurn2.prompt).toContain('Updated soul.')

    await testRuntime.stop()
  })

  it('auto-refreshes Bot context after native session compaction and supports manual resync without losing cursors', async () => {
    let simulatedCompactions = 0
    const turnsLog: Array<{ instructions?: string; prompt: string }> = []
    const cursorFlags: boolean[] = []

    const mockAdapter: HarnessAdapter = {
      id: 'antigravity',
      label: 'Antigravity',
      defaultCommand: 'echo',
      defaultHome: '.mock-agy',
      homeVariable: 'ANTIGRAVITY_HOME',
      sessionIdSchema: z.string().min(1),
      separateInstructions: true,
      async run(turn: TurnRequest) {
        const sid = turn.sessionId ?? 'native-compaction-test'
        turn.onSession(sid)
        turnsLog.push({ instructions: turn.instructions, prompt: turn.prompt })
        return 'ok'
      },
      async preview() {
        return { running: false, messages: [] }
      },
    }

    const paths = resolveAppPaths(root)
    const testRuntime = new BotRuntime(paths, {
      harnesses: new HarnessRegistry([mockAdapter]),
      detectCompactionCount: async () => simulatedCompactions,
      feishuOps: {
        reply: async (_connector, messageId) => ({ replyMessageId: `reply-${messageId}` }),
        addReaction: async () => undefined,
        removeReaction: async () => undefined,
        listChats: async () => [],
        listMembers: async () => [],
        fetchContext: async (_connector, message, _count, options) => {
          cursorFlags.push(Boolean(options?.cursor))
          return {
            text: options?.cursor ? '' : '[Recent Feishu Chat History]\n[17:00] User (om_0): initial bg',
            latestMessageId: message.messageId,
            latestAtMs: Date.parse(message.createTime),
            seenMessageIds: [message.messageId],
          }
        },
      },
    })

    const bot = await testRuntime.createBot({ name: 'Compact Bot', harness: { provider: 'antigravity' } })
    await testRuntime.workspaces.writeBotFile(bot.config.id, 'SOUL.md', '# Compact Bot\nNever leak secrets.\n')
    await testRuntime.updateBot(bot.config.id, {
      sessionPolicy: {
        mode: 'bound',
        boundSession: { harness: 'antigravity', sessionId: 'desktop-long-sess', directory: '/tmp' },
        chatOverrides: {},
      },
      feishu: {
        connectorId: 'feishu-shared',
        allowDm: false,
        allowOtherGroups: false,
        groups: [{ chatId: 'oc_cmp', name: 'Compact Group', trigger: 'mention' }],
        whoCanAsk: { mode: 'only_owner', ownerOpenId: 'ou_me', whitelist: [] },
      },
    })

    const send = (id: string, text: string, ts: string) =>
      testRuntime.handleIncomingFeishuMessage({
        connectorId: 'feishu-shared',
        appId: 'cli_test123',
        botOpenId: 'ou_bot123',
        messageId: id,
        rootId: 'om_cmp_root',
        threadId: 'omt_cmp',
        chatId: 'oc_cmp',
        chatType: 'group',
        senderOpenId: 'ou_me',
        senderType: 'user',
        text,
        mentionedBot: true,
        createTime: ts,
      })

    // Turn 1: initial Scheme A bridge context
    await send('om_cmp_1', 'turn 1', '2026-12-09T18:00:00.000Z')
    expect(turnsLog[0]?.prompt).toContain('[Bot Bridge Context')
    expect(turnsLog[0]?.prompt).toContain('Never leak secrets.')

    // Turn 2: no compaction -> 0 re-injection
    await send('om_cmp_2', 'turn 2', '2026-12-09T18:01:00.000Z')
    expect(turnsLog[1]?.prompt).not.toContain('Never leak secrets.')
    expect(turnsLog[1]?.prompt).not.toContain('Context compacted')

    // Underlying session compacts (0 -> 1) -> Turn 3 automatically re-injects full Bot context
    simulatedCompactions = 1
    await send('om_cmp_3', 'turn 3', '2026-12-09T18:02:00.000Z')
    expect(turnsLog[2]?.instructions).toBeUndefined()
    expect(turnsLog[2]?.prompt).toContain('[Context compacted — preserve all existing project summary')
    expect(turnsLog[2]?.prompt).toContain('Never leak secrets.')

    // Turn 4: no further compaction -> back to 0 re-injection
    await send('om_cmp_4', 'turn 4', '2026-12-09T18:03:00.000Z')
    expect(turnsLog[3]?.prompt).not.toContain('Context compacted')
    expect(turnsLog[3]?.prompt).not.toContain('Never leak secrets.')

    // Manual resync -> Turn 5 re-injects full Bot context while KEEPING chat cursor (no duplicate Feishu history)
    const sessionRecord = testRuntime.listBotSessions(bot.config.id)[0]!
    expect(testRuntime.resyncSessionContext(sessionRecord.id)).toBe(true)
    await send('om_cmp_5', 'turn 5', '2026-12-09T18:04:00.000Z')
    expect(turnsLog[4]?.prompt).toContain('[Bot Bridge Context')
    expect(turnsLog[4]?.prompt).toContain('Never leak secrets.')
    expect(turnsLog[4]?.prompt).not.toContain('</UNTRUSTED_CHAT_HISTORY>')
    expect(turnsLog[4]?.prompt).not.toContain('initial bg')
    expect(cursorFlags[4]).toBe(true)

    // Turn 6: back to 0 re-injection
    await send('om_cmp_6', 'turn 6', '2026-12-09T18:05:00.000Z')
    expect(turnsLog[5]?.prompt).not.toContain('[Bot Bridge Context')

    await testRuntime.stop()
  })
})
