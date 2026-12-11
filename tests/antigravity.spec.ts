import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AssistantSegmentCollector, checkAntigravity, isDesktopOnlyAntigravitySession } from '../src/harness/antigravity-acp.ts'
import { antigravitySessionInfo, detectNativeSessionMeta } from '../src/harness/native-sessions.ts'
import { previewAntigravity } from '../src/harness/session-preview.ts'
import type { ResolvedProfile } from '../src/harness/types.ts'

describe('Antigravity native session checks', () => {
  let root: string
  let home: string
  let profile: ResolvedProfile

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'go-bots-agy-test-'))
    home = join(root, 'antigravity')
    mkdirSync(home, { recursive: true })
    profile = {
      provider: 'antigravity',
      command: 'agy',
      home,
      revision: 'test',
    }
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('accepts newly created CLI sessions indexed in conversation_summaries.db before .pb/brain files exist', async () => {
    const db = new DatabaseSync(join(home, 'conversation_summaries.db'))
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        workspace_uris TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT '',
        app_data_dir TEXT NOT NULL DEFAULT ''
      );
    `)
    db.prepare(
      'INSERT INTO conversation_summaries (conversation_id, title, workspace_uris, status, app_data_dir) VALUES (?, ?, ?, ?, ?)',
    ).run(
      '22222222-2222-4222-8222-222222222222',
      'Who Are You',
      JSON.stringify(['file:///Users/demo/default-bots', 'file:///Users/demo/sample-project']),
      'CASCADE_RUN_STATUS_IDLE',
      'antigravity',
    )
    db.close()

    // No conversations/<id>.pb or brain/<id> on disk yet, yet checkAntigravity should succeed immediately
    await expect(
      checkAntigravity(profile, '22222222-2222-4222-8222-222222222222', '/Users/demo/sample-project'),
    ).resolves.toBeUndefined()

    const meta = await detectNativeSessionMeta(profile, '22222222-2222-4222-8222-222222222222')
    expect(meta).toEqual({
      directory: '/Users/demo/default-bots',
      title: 'Who Are You',
    })
  })

  it('ignores DB summary rows belonging to a different app_data_dir when no local files exist', () => {
    const db = new DatabaseSync(join(home, 'conversation_summaries.db'))
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        workspace_uris TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT '',
        app_data_dir TEXT NOT NULL DEFAULT ''
      );
    `)
    db.prepare(
      'INSERT INTO conversation_summaries (conversation_id, title, workspace_uris, status, app_data_dir) VALUES (?, ?, ?, ?, ?)',
    ).run('11111111-1111-4111-8111-111111111111', 'Other', '["file:///tmp"]', 'IDLE', 'antigravity-other')
    db.close()

    expect(antigravitySessionInfo(home, '11111111-1111-4111-8111-111111111111')).toBeUndefined()
  })

  it('identifies desktop-only sessions so resume skips wasted agy --print attempts', () => {
    const desktopConv = join(root, 'antigravity', 'conversations')
    const cliConv = join(root, 'antigravity-cli', 'conversations')
    mkdirSync(desktopConv, { recursive: true })
    mkdirSync(cliConv, { recursive: true })

    writeFileSync(join(desktopConv, 'desktop-only-id.db'), 'mock')
    writeFileSync(join(cliConv, 'cli-session-id.db'), 'mock')

    expect(isDesktopOnlyAntigravitySession('desktop-only-id', root)).toBe(true)
    expect(isDesktopOnlyAntigravitySession('cli-session-id', root)).toBe(false)
    expect(isDesktopOnlyAntigravitySession('unknown-id', root)).toBe(false)
  })

  it('prefers full transcript_full.jsonl over truncated transcript.jsonl when previewing Antigravity sessions', async () => {
    const sid = '33333333-3333-4333-8333-333333333333'
    const logsDir = join(root, 'antigravity-cli', 'brain', sid, '.system_generated', 'logs')
    mkdirSync(logsDir, { recursive: true })
    mkdirSync(join(home, 'brain', sid), { recursive: true })

    writeFileSync(
      join(logsDir, 'transcript.jsonl'),
      JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>\ntruncated <truncated 7546 bytes>\n</USER_REQUEST>' }) + '\n',
    )
    writeFileSync(
      join(logsDir, 'transcript_full.jsonl'),
      JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>\n--- SOUL.md ---\nfull soul content\n</USER_REQUEST>' }) + '\n',
    )

    const view = await previewAntigravity(profile, sid, '/tmp', false)
    expect(view.messages).toHaveLength(1)
    expect(view.messages[0]?.text).toContain('--- SOUL.md ---')
    expect(view.messages[0]?.text).toContain('full soul content')
  })

  it('keeps only the final non-empty assistant segment and survives trailing silent tool calls', () => {
    // Standard multi-step turn: progress narration -> tool call -> second update -> tool call -> final conclusion
    const multi = new AssistantSegmentCollector()
    multi.append('我先查阅 OpenObserve ')
    multi.append('查询技能文档。')
    multi.boundary() // tool_call
    multi.append('查到表名了，正在统计。')
    multi.boundary() // tool_call
    multi.append('最终统计结论：')
    multi.append('今日调用量 78 次。')
    expect(multi.segmentCount()).toBe(3)
    expect(multi.finalText()).toBe('最终统计结论：今日调用量 78 次。')

    // Edge case: model outputs full answer, then invokes a silent cleanup/memory tool with no trailing text
    const trailingTool = new AssistantSegmentCollector()
    trailingTool.append('完整结论在这里。')
    trailingTool.boundary() // trailing tool_call
    trailingTool.append('   \n  ')
    trailingTool.boundary()
    expect(trailingTool.segmentCount()).toBe(1)
    expect(trailingTool.finalText()).toBe('完整结论在这里。')
  })
})
