import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BotWorkspaceManager } from '../src/bot/workspace.ts'
import { ensureAppDirs, resolveAppPaths, type AppPaths } from '../src/infra/paths.ts'

describe('BotWorkspaceManager', () => {
  let root: string
  let paths: AppPaths
  let manager: BotWorkspaceManager

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'gobots-ws-'))
    paths = resolveAppPaths(root)
    ensureAppDirs(paths)
    manager = new BotWorkspaceManager(paths)
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('creates unlimited bots with Orca folder layout and default full-access permission', async () => {
    const a = await manager.createBot({ name: 'EC-DW-Master', description: '数据基建助手' })
    const b = await manager.createBot({ name: 'EC-DW-Master', description: '第二个同名助手' })

    expect(a.config.slug).toBe('ec-dw-master')
    expect(b.config.slug).toBe('ec-dw-master-2')
    expect(a.config.permissionMode).toBe('full-access')
    expect(a.config.active).toBe(true)
    expect(a.config.sessionPolicy.mode).toBe('isolated')
    expect(a.config.feishu.whoCanAsk.mode).toBe('only_owner')

    for (const file of ['bot.json', 'SOUL.md', 'MEMORY.md', 'AGENTS.md', 'CLAUDE.md', 'memory']) {
      expect(existsSync(join(a.dir, file))).toBe(true)
    }

    const claudeMd = await manager.readBotFile(a.config.id, 'CLAUDE.md')
    expect(claudeMd.content.trim()).toBe('@AGENTS.md')
    expect(claudeMd.readonly).toBe(true)

    const agentsMd = await manager.readBotFile(a.config.id, 'AGENTS.md')
    expect(agentsMd.content).toContain(join(paths.docsDir, 'README.md'))
    expect(agentsMd.content).toContain('SOUL.md')
    expect(agentsMd.content).not.toContain('Permission preset')
    expect(agentsMd.content).not.toContain('Session mode')
  })

  it('allows editing SOUL/MEMORY/memory topics while protecting managed files', async () => {
    const { config, dir } = await manager.createBot({ name: 'Ops Bot' })

    await manager.writeBotFile(config.id, 'SOUL.md', '# Ops Bot\nAlways verify first.\n')
    await manager.writeBotFile(config.id, 'memory/oncall.md', '# Oncall\n- Check alerts\n')

    expect(await manager.countMemoryFiles(config.slug)).toBe(2)

    await expect(manager.writeBotFile(config.id, 'AGENTS.md', 'hack')).rejects.toThrow(/managed/)
    await expect(manager.writeBotFile(config.id, 'bot.json', '{}')).rejects.toThrow(/managed/)
    await expect(manager.deleteBotFile(config.id, 'SOUL.md')).rejects.toThrow(/cannot be deleted/)

    const instructions = await manager.buildSystemInstructions(config, dir)
    expect(instructions).toContain('Always verify first.')
    expect(instructions).toContain('memory/oncall.md')
    expect(instructions).toContain(join(paths.docsDir, 'README.md'))

    await manager.deleteBotFile(config.id, 'memory/oncall.md')
    expect(await manager.countMemoryFiles(config.slug)).toBe(1)
  })
})
