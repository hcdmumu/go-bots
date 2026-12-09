import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { executable, tryExecutable } from '../infra/executable.ts'
import type { AppPaths } from '../infra/paths.ts'
import { normalizeFeishuReply, redactSecret, slugify } from '../infra/text.ts'
import {
  FeishuConnectorConfigSchema,
  type FeishuChatItem,
  type FeishuConnectorConfig,
  type FeishuMemberItem,
} from '../shared/types.ts'

const execFileAsync = promisify(execFile)
const CLI_ENV_EXTRA = {
  LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
  LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
}

const AuthStatusSchema = z.object({
  appId: z.string().regex(/^cli_[A-Za-z0-9]+$/),
  brand: z.enum(['feishu', 'lark']).default('feishu'),
  identities: z.object({
    bot: z.object({ status: z.string() }),
  }),
})

const BotInfoSchema = z.object({
  bot: z.object({
    open_id: z.string().regex(/^ou_[A-Za-z0-9]+$/),
    app_name: z.string().default(''),
  }),
})

function extractJson(raw: string): unknown {
  const start = raw.indexOf('{')
  if (start < 0) return undefined
  try {
    return JSON.parse(raw.slice(start))
  } catch {
    const firstLine = raw
      .split(/\r?\n/)
      .map(line => line.trim())
      .find(line => line.startsWith('{'))
    if (!firstLine) return undefined
    try {
      return JSON.parse(firstLine)
    } catch {
      return undefined
    }
  }
}

function formatLarkCliError(stderr: string, stdout: string, fallback?: string): string {
  const combined = `${stderr}\n${stdout}`.trim()
  const parsed = extractJson(combined) as
    | { error?: { code?: number; message?: string; missing_scopes?: string[]; console_url?: string } }
    | undefined
  const errObj = parsed?.error
  if (errObj) {
    if (errObj.code === 99991672) {
      const scopes = Array.isArray(errObj.missing_scopes) && errObj.missing_scopes.length
        ? errObj.missing_scopes.join(', ')
        : ''
      const url = typeof errObj.console_url === 'string' ? errObj.console_url : ''
      return [
        `飞书应用缺少所需权限（99991672）：${scopes || errObj.message || '请检查应用权限并发布新版本'}。`,
        '开通权限后请务必在飞书后台「版本管理与发布」中发布新版本才能生效。',
        url ? `权限申请地址：${url}` : '',
      ]
        .filter(Boolean)
        .join(' ')
    }
    if (typeof errObj.message === 'string' && errObj.message.trim()) {
      return redactSecret(errObj.message.trim()) || 'lark-cli command failed'
    }
  }
  return redactSecret(stderr.trim() || stdout.trim() || fallback) || 'lark-cli command failed'
}

export async function runLarkCli(
  cliPath: string,
  args: string[],
  options?: { stdin?: string; timeoutMs?: number },
): Promise<string> {
  const timeoutMs = options?.timeoutMs ?? 20_000
  if (options?.stdin !== undefined) {
    return new Promise<string>((resolve, reject) => {
      const child = spawn(cliPath, args, {
        env: { ...process.env, ...CLI_ENV_EXTRA },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      let stdout = ''
      let stderr = ''
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        reject(new Error(`lark-cli timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      child.stdout.setEncoding('utf8').on('data', chunk => {
        stdout += chunk
      })
      child.stderr.setEncoding('utf8').on('data', chunk => {
        stderr += chunk
      })
      child.once('error', error => {
        clearTimeout(timer)
        reject(error)
      })
      child.once('close', code => {
        clearTimeout(timer)
        if (code === 0) resolve(stdout)
        else reject(new Error(formatLarkCliError(stderr, stdout, `lark-cli exited with code ${code}`)))
      })
      child.stdin.end(options.stdin)
    })
  }

  try {
    const { stdout } = await execFileAsync(cliPath, args, {
      env: { ...process.env, ...CLI_ENV_EXTRA },
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
    })
    return stdout
  } catch (error) {
    const err = error as { stderr?: string; stdout?: string; message?: string }
    throw new Error(formatLarkCliError(err.stderr ?? '', err.stdout ?? '', err.message))
  }
}

export async function verifyLarkBotCli(cliPath: string): Promise<{
  cli: string
  appId: string
  brand: 'feishu' | 'lark'
  botOpenId: string
  botName: string
}> {
  const resolvedCli = executable(cliPath)
  const authRaw = await runLarkCli(resolvedCli, ['auth', 'status', '--json'])
  const authParsed = AuthStatusSchema.safeParse(extractJson(authRaw))
  if (!authParsed.success) {
    throw new Error('飞书 CLI 尚未完成应用初始化（auth status 未返回有效 App ID）')
  }
  if (authParsed.data.identities.bot.status !== 'ready') {
    throw new Error(`飞书机器人身份未就绪（status=${authParsed.data.identities.bot.status}），请检查 App ID 与 App Secret`)
  }

  const modeRaw = await runLarkCli(resolvedCli, ['config', 'strict-mode'])
  const mode = /strict-mode:\s*(\w+)/.exec(modeRaw)?.[1]
  if (mode !== 'bot') {
    throw new Error(`飞书 CLI 必须处于 strict-mode: bot（当前为 ${mode ?? 'unknown'}）`)
  }

  const infoRaw = await runLarkCli(resolvedCli, ['api', 'GET', '/open-apis/bot/v3/info', '--as', 'bot', '--format', 'ndjson'])
  const infoParsed = BotInfoSchema.safeParse(extractJson(infoRaw))
  if (!infoParsed.success) {
    throw new Error('无法获取机器人信息，请确认已在飞书后台开启「机器人」应用能力')
  }

  return {
    cli: resolvedCli,
    appId: authParsed.data.appId,
    brand: authParsed.data.brand,
    botOpenId: infoParsed.data.bot.open_id,
    botName: infoParsed.data.bot.app_name,
  }
}

export async function listConnectorChats(connector: FeishuConnectorConfig): Promise<FeishuChatItem[]> {
  const raw = await runLarkCli(connector.cli, [
    'im',
    '+chat-list',
    '--as',
    'bot',
    '--user-id-type',
    'open_id',
    '--page-all',
    '--page-size',
    '100',
    '--format',
    'json',
  ])
  const parsed = extractJson(raw) as Record<string, unknown> | undefined
  const data = (parsed?.data as Record<string, unknown> | undefined) ?? parsed
  const items = Array.isArray(data?.items)
    ? data.items
    : Array.isArray(data?.chats)
      ? data.chats
      : Array.isArray(parsed)
        ? parsed
        : []

  const results: FeishuChatItem[] = []
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    const chatId = typeof row.chat_id === 'string' ? row.chat_id : ''
    if (!chatId) continue
    results.push({
      chatId,
      name: typeof row.name === 'string' && row.name.trim() ? row.name.trim() : chatId,
      ...(typeof row.description === 'string' && row.description ? { description: row.description } : {}),
      ...(typeof row.owner_id === 'string' && row.owner_id ? { ownerId: row.owner_id } : {}),
      ...(typeof row.chat_mode === 'string' && row.chat_mode ? { chatMode: row.chat_mode } : {}),
    })
  }
  return results.sort((a, b) => a.name.localeCompare(b.name))
}

export async function listConnectorChatMembers(
  connector: FeishuConnectorConfig,
  chatId: string,
): Promise<FeishuMemberItem[]> {
  const raw = await runLarkCli(connector.cli, [
    'im',
    '+chat-members-list',
    '--as',
    'bot',
    '--chat-id',
    chatId,
    '--member-types',
    'user',
    '--member-id-type',
    'open_id',
    '--page-all',
    '--page-limit',
    '0',
    '--format',
    'json',
  ])
  const parsed = extractJson(raw) as Record<string, unknown> | undefined
  const data = (parsed?.data as Record<string, unknown> | undefined) ?? parsed
  const items = Array.isArray(data?.users)
    ? data.users
    : Array.isArray(data?.items)
      ? data.items
      : []

  const results: FeishuMemberItem[] = []
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    const openId =
      typeof row.member_id === 'string'
        ? row.member_id
        : typeof row.open_id === 'string'
          ? row.open_id
          : ''
    if (!openId) continue
    results.push({
      openId,
      name: typeof row.name === 'string' && row.name.trim() ? row.name.trim() : openId,
    })
  }
  return results.sort((a, b) => a.name.localeCompare(b.name))
}

export async function replyFeishuMessage(
  connector: FeishuConnectorConfig,
  messageId: string,
  markdown: string,
  idempotencyKey: string,
): Promise<{ replyMessageId?: string; replyThreadId?: string }> {
  const text = normalizeFeishuReply(markdown)
  const raw = await runLarkCli(connector.cli, [
    'im',
    '+messages-reply',
    '--as',
    'bot',
    '--message-id',
    messageId,
    '--markdown',
    text,
    '--reply-in-thread',
    '--idempotency-key',
    idempotencyKey,
    '--format',
    'json',
  ])
  const parsed = extractJson(raw) as Record<string, unknown> | undefined
  const data = (parsed?.data as Record<string, unknown> | undefined) ?? parsed
  const replyMessageId = typeof data?.message_id === 'string' ? data.message_id : undefined
  const replyThreadId = typeof data?.thread_id === 'string' ? data.thread_id : undefined
  return {
    ...(replyMessageId ? { replyMessageId } : {}),
    ...(replyThreadId ? { replyThreadId } : {}),
  }
}

export async function addFeishuReaction(
  connector: FeishuConnectorConfig,
  messageId: string,
  emoji: 'Typing' | 'DONE',
): Promise<string | undefined> {
  try {
    const raw = await runLarkCli(connector.cli, [
      'im',
      'reactions',
      'create',
      '--as',
      'bot',
      '--params',
      JSON.stringify({ message_id: messageId }),
      '--data',
      JSON.stringify({ reaction_type: { emoji_type: emoji } }),
      '--format',
      'json',
    ])
    const parsed = extractJson(raw) as Record<string, unknown> | undefined
    const data = (parsed?.data as Record<string, unknown> | undefined) ?? parsed
    return typeof data?.reaction_id === 'string' ? data.reaction_id : undefined
  } catch {
    return undefined
  }
}

export async function removeFeishuReaction(
  connector: FeishuConnectorConfig,
  messageId: string,
  reactionId: string,
): Promise<void> {
  try {
    await runLarkCli(connector.cli, [
      'im',
      'reactions',
      'delete',
      '--as',
      'bot',
      '--params',
      JSON.stringify({ message_id: messageId, reaction_id: reactionId }),
    ])
  } catch {
    // Non-fatal: reaction may already have been deleted or permission not granted.
  }
}

export class FeishuConnectorStore {
  constructor(private readonly paths: AppPaths) {}

  async list(): Promise<FeishuConnectorConfig[]> {
    if (!existsSync(this.paths.connectorsFile)) return []
    const raw = JSON.parse(await readFile(this.paths.connectorsFile, 'utf8'))
    if (!Array.isArray(raw)) return []
    return raw.map(item => FeishuConnectorConfigSchema.parse(item))
  }

  async get(id: string): Promise<FeishuConnectorConfig | undefined> {
    const all = await this.list()
    return all.find(item => item.id === id)
  }

  private async saveAll(connectors: FeishuConnectorConfig[]): Promise<void> {
    await writeFile(this.paths.connectorsFile, JSON.stringify(connectors, null, 2) + '\n', {
      encoding: 'utf8',
      mode: 0o600,
    })
  }

  larkCliStatus(): { available: boolean; path?: string } {
    const found = tryExecutable('lark-cli')
    return found ? { available: true, path: found } : { available: false }
  }

  async createManaged(input: {
    name: string
    appId: string
    appSecret: string
    brand?: 'feishu' | 'lark'
  }): Promise<FeishuConnectorConfig> {
    const larkBin = tryExecutable('lark-cli')
    if (!larkBin) {
      throw new Error('未检测到 lark-cli，请先运行 `npm install -g @larksuite/cli` 安装飞书官方 CLI')
    }

    const appId = input.appId.trim()
    const appSecret = input.appSecret.trim()
    if (!/^cli_[A-Za-z0-9]+$/.test(appId)) {
      throw new Error('App ID 格式不正确，应以 cli_ 开头')
    }
    if (!appSecret) {
      throw new Error('App Secret 不能为空')
    }

    const existing = await this.list()
    if (existing.some(item => item.appId === appId)) {
      throw new Error(`飞书应用 ${appId} 已经接入，可以直接在 Bot 设置中复用它`)
    }

    const baseId = slugify(input.name || appId).slice(0, 40)
    let id = baseId
    let idx = 2
    while (existing.some(item => item.id === id)) {
      id = `${baseId}-${idx++}`
    }

    const configDir = join(this.paths.feishuDir, id)
    const wrapperPath = join(this.paths.feishuBinDir, `lark-bot-${id}`)
    await mkdir(configDir, { recursive: true, mode: 0o700 })

    const shellQuote = (v: string) => `'${v.replaceAll("'", "'\\''")}'`
    const script = [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      `export LARKSUITE_CLI_CONFIG_DIR=${shellQuote(configDir)}`,
      `exec ${shellQuote(larkBin)} "$@"`,
      '',
    ].join('\n')
    await writeFile(wrapperPath, script, { encoding: 'utf8', mode: 0o700 })
    await chmod(wrapperPath, 0o700)

    try {
      await runLarkCli(
        wrapperPath,
        ['config', 'init', '--app-id', appId, '--app-secret-stdin', '--brand', input.brand ?? 'feishu'],
        { stdin: `${appSecret}\n`, timeoutMs: 25_000 },
      )
      await runLarkCli(wrapperPath, ['config', 'strict-mode', 'bot', '--global'])
      const verified = await verifyLarkBotCli(wrapperPath)
      const now = new Date().toISOString()
      const connector = FeishuConnectorConfigSchema.parse({
        id,
        name: input.name.trim() || verified.botName || appId,
        cli: verified.cli,
        appId: verified.appId,
        botOpenId: verified.botOpenId,
        botName: verified.botName,
        brand: verified.brand,
        managed: true,
        createdAt: now,
        updatedAt: now,
      })
      await this.saveAll([...existing, connector])
      return connector
    } catch (error) {
      await rm(wrapperPath, { force: true }).catch(() => {})
      await rm(configDir, { recursive: true, force: true }).catch(() => {})
      throw error
    }
  }

  async importExistingCli(input: { name?: string; cli: string }): Promise<FeishuConnectorConfig> {
    const verified = await verifyLarkBotCli(input.cli.trim())
    const existing = await this.list()
    if (existing.some(item => item.appId === verified.appId)) {
      throw new Error(`飞书应用 ${verified.appId} 已经存在于连接器列表中`)
    }

    const baseId = slugify(input.name || verified.botName || verified.appId).slice(0, 40)
    let id = baseId
    let idx = 2
    while (existing.some(item => item.id === id)) {
      id = `${baseId}-${idx++}`
    }

    const now = new Date().toISOString()
    const connector = FeishuConnectorConfigSchema.parse({
      id,
      name: input.name?.trim() || verified.botName || verified.appId,
      cli: verified.cli,
      appId: verified.appId,
      botOpenId: verified.botOpenId,
      botName: verified.botName,
      brand: verified.brand,
      managed: false,
      createdAt: now,
      updatedAt: now,
    })
    await this.saveAll([...existing, connector])
    return connector
  }

  async updateOwner(id: string, openId: string | null, name?: string | null): Promise<FeishuConnectorConfig> {
    const existing = await this.list()
    const index = existing.findIndex(item => item.id === id)
    if (index < 0) throw new Error(`Connector not found: ${id}`)
    const current = existing[index]!
    const cleanId = openId?.trim() || undefined
    const cleanName = name?.trim() || undefined
    const updated = FeishuConnectorConfigSchema.parse({
      ...current,
      defaultOwnerOpenId: cleanId,
      defaultOwnerName: cleanId ? cleanName : undefined,
      updatedAt: new Date().toISOString(),
    })
    const next = [...existing]
    next[index] = updated
    await this.saveAll(next)
    return updated
  }

  async remove(id: string): Promise<void> {
    const existing = await this.list()
    const target = existing.find(item => item.id === id)
    if (!target) throw new Error(`Connector not found: ${id}`)
    await this.saveAll(existing.filter(item => item.id !== id))
    if (target.managed) {
      await rm(target.cli, { force: true }).catch(() => {})
      await rm(join(this.paths.feishuDir, id), { recursive: true, force: true }).catch(() => {})
    }
  }
}
