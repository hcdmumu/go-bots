import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resolveAppPaths } from '../src/infra/paths.ts'
import { BotRuntime } from '../src/runtime/engine.ts'
import { startHttpServer, type HttpServerHandle } from '../src/server/http.ts'

describe('HTTP API', () => {
  let root: string
  let runtime: BotRuntime
  let server: HttpServerHandle

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'gobots-api-'))
    runtime = new BotRuntime(resolveAppPaths(root))
    await runtime.start()
    server = await startHttpServer(runtime, { port: 0 })
  })

  afterEach(async () => {
    await server.close()
    await runtime.stop()
    await rm(root, { recursive: true, force: true })
  })

  it('serves meta, docs, bot CRUD, and workspace files', async () => {
    const metaRes = await fetch(`${server.url}/api/meta`)
    expect(metaRes.status).toBe(200)
    const meta = (await metaRes.json()) as { harnesses: { id: string }[]; feishuGuide: { batchImportJson: string } }
    expect(meta.harnesses.map(h => h.id)).toEqual(['antigravity', 'codex', 'claude', 'dsh'])
    expect(meta.feishuGuide.batchImportJson).toContain('im:message:send_as_bot')

    const docsRes = await fetch(`${server.url}/api/docs`)
    const docs = (await docsRes.json()) as { files: string[] }
    expect(docs.files).toContain('README.md')
    expect(docs.files).toContain('architecture.md')

    // Create bot
    const createRes = await fetch(`${server.url}/api/bots`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Test Bot', description: 'API Test' }),
    })
    expect(createRes.status).toBe(201)
    const { bot } = (await createRes.json()) as { bot: { config: { id: string; permissionMode: string; active: boolean } } }
    expect(bot.config.permissionMode).toBe('full-access')
    expect(bot.config.active).toBe(true)

    // Toggle pause
    const patchRes = await fetch(`${server.url}/api/bots/${bot.config.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ active: false }),
    })
    expect(patchRes.status).toBe(200)
    const patched = (await patchRes.json()) as { bot: { config: { active: boolean } } }
    expect(patched.bot.config.active).toBe(false)

    // Edit SOUL.md
    const writeRes = await fetch(`${server.url}/api/bots/${bot.config.id}/file`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'SOUL.md', content: '# Updated Soul\n' }),
    })
    expect(writeRes.status).toBe(200)

    const readRes = await fetch(`${server.url}/api/bots/${bot.config.id}/file?path=SOUL.md`)
    const readData = (await readRes.json()) as { content: string }
    expect(readData.content).toBe('# Updated Soul\n')

    // Seed 3 sessions to test pagination & delete
    const createdIds: string[] = []
    for (let i = 1; i <= 3; i++) {
      const s = runtime.store.createSession({
        botId: bot.config.id,
        source: 'feishu',
        connectorId: 'c1',
        chatId: 'oc_1',
        chatName: 'Group',
        chatType: 'group',
        threadKey: `oc_1:om_${i}`,
        rootMessageId: `om_${i}`,
        title: `Session ${i}`,
        originUserId: 'ou_1',
        originUserName: 'Me',
        harness: 'antigravity',
        permissionMode: 'full-access',
        directory: '/tmp',
        bound: false,
        status: 'completed',
        turnCount: 1,
        lastMessagePreview: `msg ${i}`,
      })
      createdIds.push(s.id)
    }

    const page1Res = await fetch(`${server.url}/api/bots/${bot.config.id}/sessions?page=1&pageSize=2`)
    expect(page1Res.status).toBe(200)
    const page1 = (await page1Res.json()) as { sessions: { id: string }[]; total: number; page: number; totalPages: number }
    expect(page1.total).toBe(3)
    expect(page1.totalPages).toBe(2)
    expect(page1.sessions).toHaveLength(2)

    const page2Res = await fetch(`${server.url}/api/bots/${bot.config.id}/sessions?page=2&pageSize=2`)
    const page2 = (await page2Res.json()) as { sessions: { id: string }[]; page: number }
    expect(page2.page).toBe(2)
    expect(page2.sessions).toHaveLength(1)

    const delSessionRes = await fetch(`${server.url}/api/sessions/${createdIds[0]}`, { method: 'DELETE' })
    expect(delSessionRes.status).toBe(200)
    const afterDel = (await (await fetch(`${server.url}/api/bots/${bot.config.id}/sessions?page=1&pageSize=2`)).json()) as {
      total: number
      totalPages: number
    }
    expect(afterDel.total).toBe(2)
    expect(afterDel.totalPages).toBe(1)

    // Test deleteNative=true removes the native session files on disk
    const fakeAgyHome = join(root, 'fake-agy')
    const nativeId = '11111111-2222-4333-8444-555555555555'
    await mkdir(join(fakeAgyHome, 'conversations'), { recursive: true })
    await mkdir(join(fakeAgyHome, 'brain', nativeId), { recursive: true })
    const pbFile = join(fakeAgyHome, 'conversations', `${nativeId}.pb`)
    await writeFile(pbFile, 'dummy', 'utf8')
    await runtime.updateBot(bot.config.id, { harness: { provider: 'antigravity', home: fakeAgyHome } })
    const nativeSess = runtime.store.createSession({
      botId: bot.config.id,
      source: 'feishu',
      connectorId: 'c1',
      chatId: 'oc_1',
      chatName: 'Group',
      chatType: 'group',
      threadKey: 'oc_1:om_native',
      rootMessageId: 'om_native',
      title: 'Native Session',
      originUserId: 'ou_1',
      originUserName: 'Me',
      harness: 'antigravity',
      permissionMode: 'full-access',
      directory: '/tmp',
      nativeSessionId: nativeId,
      bound: false,
      status: 'completed',
      turnCount: 1,
      lastMessagePreview: 'msg',
    })
    const delNativeRes = await fetch(`${server.url}/api/sessions/${nativeSess.id}?deleteNative=true`, { method: 'DELETE' })
    expect(delNativeRes.status).toBe(200)
    const delNativeData = (await delNativeRes.json()) as { ok: boolean; nativeDeleted: boolean; deletedPaths: string[] }
    expect(delNativeData.nativeDeleted).toBe(true)
    expect(existsSync(pbFile)).toBe(false)
    expect(existsSync(join(fakeAgyHome, 'brain', nativeId))).toBe(false)

    // Delete bot
    const delRes = await fetch(`${server.url}/api/bots/${bot.config.id}`, { method: 'DELETE' })
    expect(delRes.status).toBe(200)

    // Global logs & 7-day retention pruning
    runtime.log('warn', 'test warning log')
    const logsRes = await fetch(`${server.url}/api/logs?level=warn&search=warning`)
    expect(logsRes.status).toBe(200)
    const logsData = (await logsRes.json()) as { retentionDays: number; logs: { message: string }[] }
    expect(logsData.retentionDays).toBe(7)
    expect(logsData.logs.some(l => l.message === 'test warning log')).toBe(true)

    // Pruning with future clock (> 7 days) removes older entries
    const futureMs = Date.now() + 8 * 24 * 60 * 60_000
    expect(runtime.store.pruneOldLogs(7, futureMs)).toBeGreaterThan(0)
    expect(runtime.store.listLogs()).toHaveLength(0)
  })
})
