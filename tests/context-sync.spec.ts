import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildInstructionDelta, computeLineDiff } from '../src/bot/context-sync.ts'
import type { SessionContextState } from '../src/bot/store.ts'
import { BotWorkspaceManager } from '../src/bot/workspace.ts'
import { assembleFeishuContext, feishuContextScopeKey, filterMessagesAfterCursor, type FeishuContextMessage } from '../src/feishu/context.ts'
import { antigravityTranscriptPath, detectNativeCompactionCount } from '../src/harness/native-sessions.ts'
import { ensureAppDirs, resolveAppPaths, type AppPaths } from '../src/infra/paths.ts'

describe('context-sync & incremental Feishu context', () => {
  let root: string
  let paths: AppPaths
  let manager: BotWorkspaceManager

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'gobots-ctx-sync-'))
    paths = resolveAppPaths(root)
    ensureAppDirs(paths)
    manager = new BotWorkspaceManager(paths)
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('builds pure static instructions with SuperAgent-style on-demand fetch guidance and computes deltas', async () => {
    const { config, dir } = await manager.createBot({ name: 'SIF Helper' })
    await manager.writeBotFile(config.id, 'SOUL.md', '# SIF Helper\nAlways check logs first.\n')
    await manager.writeBotFile(config.id, 'MEMORY.md', '# Memory\n- 2026-12-08: Default cluster is ali-sz\n')
    await manager.writeBotFile(config.id, 'memory/deploy.md', '# Deploy\n- Use blue/green\n')

    const snap1 = await manager.buildInstructionSnapshot(config, dir, 'lark-cli-yebot')
    expect(snap1.rulesText).toContain('Feishu Context, On-Demand Fetch & Clarification')
    expect(snap1.rulesText).toContain('Ambiguous references')
    expect(snap1.rulesText).toContain('Placeholders are not contents')
    expect(snap1.rulesText).toContain('Exhaust visible context before asking')
    expect(snap1.rulesText).toContain('--chat-id <chat_id>')
    expect(snap1.bridgeText).toContain('[Bot Bridge Context')
    expect(snap1.bridgeText).toContain('Always check logs first.')
    expect(snap1.bridgeText).toContain('Default cluster is ali-sz')

    const state1: SessionContextState = {
      sessionRecordId: 'sess-1',
      rulesHash: snap1.rulesHash,
      soulHash: snap1.soulHash,
      memoryHash: snap1.memoryHash,
      memoryText: snap1.memoryText,
      topicsHash: snap1.topicsHash,
      topicsSnapshot: snap1.topicsSnapshot,
      compactionCount: 0,
      updatedAt: new Date().toISOString(),
    }

    // Nothing changed -> 0 bytes delta
    const snap1Again = await manager.buildInstructionSnapshot(config, dir, 'lark-cli-yebot')
    expect(buildInstructionDelta(state1, snap1Again)).toBeUndefined()

    // Small MEMORY.md edit + topic file change -> line-level diffs
    await manager.writeBotFile(
      config.id,
      'MEMORY.md',
      '# Memory\n- 2026-12-08: Default cluster is ali-sz\n- 2026-12-09: Always report P50 and P95\n',
    )
    await manager.writeBotFile(config.id, 'memory/deploy.md', '# Deploy\n- Use blue/green\n- Notify QA first\n')
    await manager.writeBotFile(config.id, 'memory/alerts.md', '# Alerts\n- Watch 5xx spike\n')

    const snap2 = await manager.buildInstructionSnapshot(config, dir, 'lark-cli-yebot')
    const delta2 = buildInstructionDelta(state1, snap2)
    expect(delta2).toBeDefined()
    expect(delta2).toContain('MEMORY.md changed')
    expect(delta2).toContain('Added:\n- 2026-12-09: Always report P50 and P95')
    expect(delta2).not.toContain('SOUL.md was updated')
    expect(delta2).toContain('Changed: memory/deploy.md')
    expect(delta2).toContain('New: memory/alerts.md, read it if relevant')

    // SOUL.md edit -> replacement notice
    await manager.writeBotFile(config.id, 'SOUL.md', '# SIF Helper\nBe extra concise.\n')
    const state2: SessionContextState = {
      ...state1,
      memoryHash: snap2.memoryHash,
      memoryText: snap2.memoryText,
      topicsHash: snap2.topicsHash,
      topicsSnapshot: snap2.topicsSnapshot,
    }
    const snap3 = await manager.buildInstructionSnapshot(config, dir, 'lark-cli-yebot')
    const delta3 = buildInstructionDelta(state2, snap3)
    expect(delta3).toContain('[Your SOUL.md was updated')
    expect(delta3).toContain('Be extra concise.')
    expect(delta3).not.toContain('MEMORY.md changed')
  })

  it('computes accurate multiset line diffs', () => {
    const diff = computeLineDiff('- A\n- B\n- C\n', '- A\n- C\n- D\n')
    expect(diff.added).toEqual(['- D'])
    expect(diff.removed).toEqual(['- B'])
  })

  it('handles first-visit background, incremental follow-ups, and unseen parent replies cleanly', () => {
    expect(feishuContextScopeKey({})).toBe('main')
    expect(feishuContextScopeKey({ rootId: 'om_root', threadId: 'omt_1' })).toBe('thread:om_root')
    expect(feishuContextScopeKey({ threadId: 'omt_1' })).toBe('thread:omt_1')

    const threadHistory: FeishuContextMessage[] = [
      { messageId: 'om_1', senderName: 'Alice', senderType: 'user', createTime: '2026-12-09 17:00:00', text: 'first msg' },
      { messageId: 'om_2', senderName: 'Bot', senderType: 'app', createTime: '2026-12-09 17:01:00', text: 'bot reply 1' },
    ]

    // First contact: full thread context
    const first = assembleFeishuContext({
      message: { messageId: 'om_3', createTime: '2026-12-09 17:02:00', rootId: 'om_1', threadId: 'omt_1' },
      threadMsgs: [...threadHistory, { messageId: 'om_3', senderName: 'Bob', senderType: 'user', createTime: '2026-12-09 17:02:00', text: 'follow up' }],
      recentMsgs: [],
    })
    expect(first.text).toContain('[Current Feishu Thread Context]')
    expect(first.text).toContain('first msg')
    expect(first.text).toContain('bot reply 1')
    expect(first.seenMessageIds).toContain('om_1')
    expect(first.seenMessageIds).toContain('om_2')

    // Follow-up with no new bystander messages -> empty string
    const cursorAfterTurn1 = {
      lastSeenMessageId: 'om_4',
      lastSeenAtMs: Date.parse('2026-12-09T17:03:00'),
      seenIds: ['om_1', 'om_2', 'om_3', 'om_4'],
    }
    const quietFollowUp = assembleFeishuContext({
      message: { messageId: 'om_5', createTime: '2026-12-09 17:04:00', rootId: 'om_1', threadId: 'omt_1', parentId: 'om_4' },
      threadMsgs: [
        ...threadHistory,
        { messageId: 'om_3', senderName: 'Bob', senderType: 'user', createTime: '2026-12-09 17:02:00', text: 'follow up' },
        { messageId: 'om_4', senderName: 'Bot', senderType: 'app', createTime: '2026-12-09 17:03:00', text: 'bot reply 2' },
        { messageId: 'om_5', senderName: 'Bob', senderType: 'user', createTime: '2026-12-09 17:04:00', text: 'next question' },
      ],
      recentMsgs: [
        { messageId: 'om_unrelated', senderName: 'Carol', senderType: 'user', createTime: '2026-12-09 17:03:30', text: 'unrelated main chat' },
      ],
      parentMsg: { messageId: 'om_4', senderName: 'Bot', senderType: 'app', createTime: '2026-12-09 17:03:00', text: 'bot reply 2' },
      cursor: cursorAfterTurn1,
    })
    expect(quietFollowUp.text).toBe('')

    // Follow-up with 1 bystander message AND quoting an older unseen message om_old
    const activeFollowUp = assembleFeishuContext({
      message: { messageId: 'om_7', createTime: '2026-12-09 17:06:00', rootId: 'om_1', threadId: 'omt_1', parentId: 'om_old' },
      threadMsgs: [
        ...threadHistory,
        { messageId: 'om_4', senderName: 'Bot', senderType: 'app', createTime: '2026-12-09 17:03:00', text: 'bot reply 2' },
        { messageId: 'om_6', senderName: 'Dave', senderType: 'user', createTime: '2026-12-09 17:05:00', text: 'also check P95' },
        { messageId: 'om_7', senderName: 'Bob', senderType: 'user', createTime: '2026-12-09 17:06:00', text: 'use that format' },
      ],
      recentMsgs: [],
      parentMsg: { messageId: 'om_old', senderName: 'PM', senderType: 'user', createTime: '2026-12-09 16:30:00', text: 'return trace_id' },
      cursor: cursorAfterTurn1,
    })
    expect(activeFollowUp.text).toContain('[Replied-To Message]')
    expect(activeFollowUp.text).toContain('return trace_id')
    expect(activeFollowUp.text).toContain('[New messages in this thread since your last reply]')
    expect(activeFollowUp.text).toContain('also check P95')
    expect(activeFollowUp.text).not.toContain('first msg')
    expect(activeFollowUp.text).not.toContain('bot reply 1')

    // Direct helper check on timestamp fallback when anchor ID is no longer in page
    const filtered = filterMessagesAfterCursor(
      [
        { messageId: 'om_a', senderName: 'A', senderType: 'user', createTime: '2026-12-09 17:00:00', text: 'old' },
        { messageId: 'om_b', senderName: 'B', senderType: 'user', createTime: '2026-12-09 17:05:00', text: 'new' },
      ],
      { lastSeenMessageId: 'om_missing', lastSeenAtMs: Date.parse('2026-12-09T17:03:00'), seenIds: [] },
      'om_curr',
    )
    expect(filtered.map(m => m.messageId)).toEqual(['om_b'])
  })

  it('counts Antigravity CHECKPOINT compaction entries without false positives from prose', async () => {
    const fakeHome = join(root, '.gemini', 'antigravity')
    const sessionId = '11111111-2222-3333-4444-555555555555'
    const transcript = antigravityTranscriptPath(fakeHome, sessionId)
    await mkdir(join(fakeHome, 'brain', sessionId, '.system_generated', 'logs'), { recursive: true })
    await writeFile(
      transcript,
      [
        JSON.stringify({ type: 'USER_INPUT', content: 'hello' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'Talking about "CHECKPOINT" in prose' }),
        JSON.stringify({ type: 'CHECKPOINT', content: '# Resuming from a compaction\n...' }),
        JSON.stringify({ type: 'USER_INPUT', content: 'continue' }),
        JSON.stringify({ type: 'CHECKPOINT', content: '# Resuming from a compaction\n...' }),
      ].join('\n') + '\n',
      'utf8',
    )

    const count = await detectNativeCompactionCount(
      { provider: 'antigravity', command: 'agy', home: fakeHome, revision: 'test' },
      sessionId,
      root,
    )
    expect(count).toBe(2)
  })
})
