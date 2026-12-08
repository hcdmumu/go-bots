import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { z } from 'zod'
import { executable } from '../infra/executable.ts'
import type { HarnessModelCatalog } from '../shared/types.ts'
import { antigravityEnv, extractAntigravityModels, withAntigravityAcp } from './antigravity-acp.ts'
import type { ResolvedProfile } from './types.ts'

const exec = promisify(execFile)
const TIMEOUT_MS = 10_000
const BUFFER = 2 * 1024 * 1024
const token = z.string().min(1)
const Model = z.object({ id: token, label: z.string(), efforts: z.array(token) })
const DshCatalog = z.object({ provider: token, defaultModel: token, models: z.array(Model) })
const CodexCatalog = z.object({
  models: z.array(
    z.object({
      slug: token,
      display_name: z.string(),
      visibility: z.string(),
      supported_reasoning_levels: z.array(z.object({ effort: token })).default([]),
    }),
  ),
})
const ClaudeCatalog = z.object({
  type: z.literal('control_response'),
  response: z.object({
    subtype: z.literal('success'),
    request_id: z.literal('gobots-models'),
    response: z.object({
      models: z.array(
        z.object({
          value: token,
          displayName: z.string(),
          supportsEffort: z.boolean().optional(),
          supportedEffortLevels: z.array(token).optional(),
        }),
      ),
    }),
  }),
})

export async function codexModels(profile: ResolvedProfile): Promise<HarnessModelCatalog> {
  const result = await exec(executable(profile.command), ['debug', 'models', '--bundled'], {
    cwd: tmpdir(),
    env: { ...process.env, CODEX_HOME: profile.home },
    timeout: TIMEOUT_MS,
    killSignal: 'SIGKILL',
    maxBuffer: BUFFER,
  })
  const catalog = CodexCatalog.parse(JSON.parse(result.stdout))
  return {
    models: catalog.models
      .filter(model => model.visibility === 'list')
      .map(model => ({
        id: model.slug,
        label: model.display_name,
        efforts: model.supported_reasoning_levels.map(level => level.effort),
      })),
  }
}

export async function claudeModels(profile: ResolvedProfile): Promise<HarnessModelCatalog> {
  const child = spawn(
    executable(profile.command),
    [
      '--bare',
      '--print',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--strict-mcp-config',
      '--setting-sources',
      '',
    ],
    {
      cwd: tmpdir(),
      env: {
        ...process.env,
        CLAUDE_CONFIG_DIR: profile.home,
        CLAUDECODE: undefined,
        CLAUDE_CODE_ENTRYPOINT: undefined,
        CLAUDE_CODE_SESSION_ID: undefined,
      },
      stdio: ['pipe', 'pipe', 'ignore'],
      signal: AbortSignal.timeout(TIMEOUT_MS),
      killSignal: 'SIGKILL',
    },
  )
  const closed = once(child, 'close').catch(() => {})
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  child.stdin.on('error', () => {})
  child.stdin.write(
    JSON.stringify({ type: 'control_request', request_id: 'gobots-models', request: { subtype: 'initialize' } }) + '\n',
  )
  try {
    for await (const line of lines) {
      let value: unknown
      try {
        value = JSON.parse(line)
      } catch {
        continue
      }
      const message = ClaudeCatalog.safeParse(value)
      if (!message.success) continue
      const models = message.data.response.response.models.map(model => ({
        id: model.value,
        label: model.displayName,
        efforts: model.supportsEffort === false ? [] : (model.supportedEffortLevels ?? []),
      }))
      return { models, ...(models.some(model => model.id === 'default') ? { defaultModel: 'default' } : {}) }
    }
    throw new Error('Claude Code did not return its model catalog')
  } finally {
    child.stdin.end()
    lines.close()
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await closed
  }
}

const dshCatalogPlugin = `export default function apply(ctx, config) {
  setTimeout(async () => {
    const exit = ctx.get('appExit')
    try {
      await ctx.get('loader')?.await()
      const selection = ctx.get('agentDefaultModel').currentSelection()
      const provider = config.provider || selection.provider
      const llm = ctx.get('llm')
      const listed = await llm.listModels(provider).catch(() => [])
      const models = await Promise.all(listed.map(async ({id, name}) => {
        const known = await llm.resolveModelInfo(provider, id).catch(() => undefined)
        return {id, label: name || id, efforts: known?.reasoning?.efforts.map(option => option.id) ?? []}
      }))
      console.log('GOBOTS_MODEL_CATALOG ' + JSON.stringify({provider, defaultModel: selection.model, models}))
      exit(0)
    } catch { exit(1) }
  }, 0)
}`

export async function dshModels(profile: ResolvedProfile, provider?: string): Promise<HarnessModelCatalog> {
  const directory = await mkdtemp(join(tmpdir(), 'gobots-dsh-models-'))
  try {
    const plugin = join(directory, 'catalog.mjs')
    const patch = join(directory, 'catalog.yml')
    await Promise.all([
      writeFile(plugin, dshCatalogPlugin, { mode: 0o600 }),
      writeFile(
        patch,
        JSON.stringify([
          { id: 'headless-runner', disabled: true },
          { id: 'headless-startup', disabled: true },
          {
            insert: [
              {
                id: 'gobots-model-catalog',
                name: plugin,
                inject: ['llm', 'agentDefaultModel'],
                config: { provider },
              },
            ],
          },
        ]),
        { mode: 0o600 },
      ),
    ])
    const { stdout } = await exec(executable(profile.command), ['--profile', 'headless', '--patch', patch], {
      cwd: tmpdir(),
      env: { ...process.env, DSH_HOME: profile.home },
      timeout: TIMEOUT_MS,
      killSignal: 'SIGKILL',
      maxBuffer: BUFFER,
    })
    const prefix = 'GOBOTS_MODEL_CATALOG '
    const line = stdout.split(/\r?\n/).find(row => row.startsWith(prefix))
    if (!line) throw new Error('DSH did not return its model catalog')
    return DshCatalog.parse(JSON.parse(line.slice(prefix.length)))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

export async function antigravityModels(profile: ResolvedProfile): Promise<HarnessModelCatalog> {
  const probeRoot = await mkdtemp(join(tmpdir(), 'gobots-agy-models-'))
  try {
    const args = ['--gemini-dir', probeRoot, '--app-data-dir', 'probe']
    return await withAntigravityAcp(
      executable(profile.command),
      args,
      antigravityEnv(profile.home),
      tmpdir(),
      AbortSignal.timeout(15_000),
      async client => {
        const opened = await client.request('session/new', { cwd: tmpdir(), mcpServers: [] })
        const sessionId = typeof opened?.sessionId === 'string' ? opened.sessionId : undefined
        try {
          const catalog = extractAntigravityModels(opened)
          if (!catalog.models.length) throw new Error('Antigravity did not return its model catalog')
          return catalog
        } finally {
          if (sessionId) await client.request('session/close', { sessionId }).catch(() => {})
        }
      },
    )
  } finally {
    await rm(probeRoot, { recursive: true, force: true })
  }
}
