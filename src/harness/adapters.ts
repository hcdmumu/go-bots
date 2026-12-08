import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { z } from 'zod'
import { executable, GIT_LOCATION } from '../infra/executable.ts'
import { NativeSessionIdSchema, type PermissionMode } from '../shared/types.ts'
import { checkAntigravity, runAntigravityTurn } from './antigravity-acp.ts'
import { runCodexQueuedTurn } from './codex-queue.ts'
import { antigravityModels, claudeModels, codexModels, dshModels } from './native-models.ts'
import {
  checkClaude,
  checkCodex,
  CodexWriterConflict,
  deleteAntigravityNativeSession,
  deleteClaudeNativeSession,
  deleteCodexNativeSession,
  deleteDshNativeSession,
  dshHistory,
  json,
  record,
  redactDiagnostic,
} from './native-sessions.ts'
import { previewAntigravity, previewClaude, previewCodex } from './session-preview.ts'
import {
  HarnessRegistry,
  ProcessNotStarted,
  type HarnessAdapter,
  type ModelSelection,
  type TurnRequest,
} from './types.ts'

const exec = promisify(execFile)
const uuidSchema = z.guid().transform(value => value.toLowerCase())
const claudeSnapshotSupport = new Map<string, Promise<boolean>>()

async function claudePromptFlags(command: string, instructions?: string): Promise<string[]> {
  if (!instructions) return []
  const program = executable(command)
  let support = claudeSnapshotSupport.get(program)
  if (!support) {
    support = exec(program, ['--help'], { timeout: 3000, killSignal: 'SIGKILL' })
      .then(({ stdout }) => stdout.includes('--system-prompt-snapshot'), () => false)
    claudeSnapshotSupport.set(program, support)
  }
  return ['--append-system-prompt', instructions, ...((await support) ? ['--system-prompt-snapshot', 'off'] : [])]
}

function codexSandboxMode(permission: PermissionMode): string {
  switch (permission) {
    case 'read-only':
      return 'read-only'
    case 'workspace-write':
      return 'workspace-write'
    case 'full-access':
    default:
      return 'danger-full-access'
  }
}

function claudePermissionFlags(permission: PermissionMode): string[] {
  switch (permission) {
    case 'read-only':
      return ['--permission-mode', 'plan']
    case 'workspace-write':
      return ['--permission-mode', 'acceptEdits']
    case 'full-access':
    default:
      return ['--permission-mode', 'bypassPermissions', '--settings', '{"sandbox":{"enabled":false}}']
  }
}

function dshPermissionEnv(permission: PermissionMode): string {
  switch (permission) {
    case 'read-only':
      return 'read-only'
    case 'workspace-write':
      return 'workspace-write'
    case 'full-access':
    default:
      return 'danger-full-access'
  }
}

interface CliEvent {
  session?: unknown
  output?: unknown
  done?: boolean
  failed?: boolean
  diagnostic?: unknown
}

interface CliProtocol {
  args(turn: TurnRequest, patchPath?: string): string[] | Promise<string[]>
  event(row: Record<string, unknown>): CliEvent
  environment?(permission: PermissionMode): NodeJS.ProcessEnv
  modelPatch?(model: ModelSelection): unknown
  systemPromptPlugin?: string
}

const dshInstructionsPlugin = `export default function apply(ctx, config) {
  return ctx.systemPrompt.section({
    name: 'go-bots-instructions', order: 9999, text: config.text, interpolate: false,
  })
}`

async function runCliProcess(
  program: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  turn: TurnRequest,
  label: string,
  protocol: CliProtocol,
): Promise<string> {
  const child = spawn(program, args, { cwd: turn.directory, detached: true, env, stdio: ['pipe', 'pipe', 'pipe'] })
  const kill = (sig: NodeJS.Signals) => {
    if (child.pid === undefined) return
    try {
      process.kill(-child.pid, sig)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    }
  }
  let force: ReturnType<typeof setTimeout> | undefined
  const stop = () => {
    kill('SIGTERM')
    force ??= setTimeout(() => kill('SIGKILL'), 2000)
  }
  const closed = once(child, 'close').catch((error: unknown) => {
    throw new ProcessNotStarted(`${label} could not start`, { cause: error })
  })
  turn.signal.addEventListener('abort', stop, { once: true })
  if (turn.signal.aborted) stop()

  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-4096)
  })
  child.stdin.on('error', () => {})
  child.stdin.end(turn.prompt)

  let done = false
  let failed = false
  let output: unknown
  let diagnostic: string | undefined
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })

  const consume = async () => {
    for await (const line of lines) {
      const row = json(line)
      if (!row) continue
      const event = protocol.event(row)
      if (typeof event.session === 'string') turn.onSession(event.session)
      if (event.done) done = true
      if (event.failed) failed = true
      if (typeof event.diagnostic === 'string') diagnostic = event.diagnostic
      if (event.output !== undefined) output = event.output
    }
  }

  try {
    const [[exitCode]] = await Promise.all([closed, consume()])
    if (turn.signal.aborted) throw new Error(`${label} turn was stopped or timed out`)
    if (exitCode !== 0 || failed || !done) {
      const errorLines = stderr.trim().split(/\r?\n/).filter(Boolean)
      const nativeDetail = diagnostic || errorLines.findLast(line => /^error:/i.test(line)) || errorLines.at(-1)
      const detail = redactDiagnostic(nativeDetail)
      if (turn.profile.provider === 'codex' && turn.sessionId) {
        const conflict = `thread ${turn.sessionId} already has an active writer`
        if (diagnostic?.includes(conflict) || stderr.includes(conflict)) {
          throw new CodexWriterConflict(turn.sessionId)
        }
      }
      throw new Error(`${label} execution failed${detail ? `: ${detail}` : ''}`)
    }
    return typeof output === 'string' ? output.trim() : output !== undefined ? JSON.stringify(output) : ''
  } finally {
    lines.close()
    turn.signal.removeEventListener('abort', stop)
    clearTimeout(force)
    kill('SIGKILL')
    await closed.catch(() => {})
  }
}

function createCliAdapter(identity: Omit<HarnessAdapter, 'run'>, protocol: CliProtocol): HarnessAdapter {
  return {
    ...identity,
    async run(turn) {
      const program = executable(turn.profile.command)
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        ...Object.fromEntries(GIT_LOCATION.map(name => [name, undefined])),
        CLAUDECODE: undefined,
        CLAUDE_CODE_ENTRYPOINT: undefined,
        CLAUDE_CODE_SESSION_ID: undefined,
        [identity.homeVariable]: turn.profile.home,
        ...protocol.environment?.(turn.permissionMode),
      }
      const patch = turn.model && protocol.modelPatch?.(turn.model)
      const hasInstructions = Boolean(turn.instructions && protocol.systemPromptPlugin)
      const scratch = patch || hasInstructions ? await mkdtemp(join(tmpdir(), 'gobots-turn-')) : undefined
      try {
        const patchPath = scratch ? join(scratch, 'turn.yml') : undefined
        if (patchPath) {
          const overlays: unknown[] = patch ? [patch] : []
          if (hasInstructions) {
            const plugin = join(scratch!, 'instructions.mjs')
            await writeFile(plugin, protocol.systemPromptPlugin!, { mode: 0o600 })
            overlays.push({
              insert: [
                {
                  id: 'go-bots-instructions',
                  name: plugin,
                  inject: ['systemPrompt'],
                  config: { text: turn.instructions },
                },
              ],
            })
          }
          await writeFile(patchPath, JSON.stringify(overlays), { mode: 0o600 })
        }
        const args = await protocol.args(turn, patchPath)
        turn.signal.throwIfAborted()
        try {
          return await runCliProcess(program, args, env, turn, identity.label, protocol)
        } catch (error) {
          if (error instanceof CodexWriterConflict && turn.profile.provider === 'codex' && turn.sessionId) {
            return await runCodexQueuedTurn(program, env, turn)
          }
          throw error
        }
      } finally {
        if (scratch) await rm(scratch, { recursive: true, force: true })
      }
    },
  }
}

export function createNativeHarnesses(): HarnessRegistry {
  return new HarnessRegistry([
    {
      id: 'antigravity',
      label: 'Antigravity',
      defaultCommand: 'agy',
      defaultHome: join('.gemini', 'antigravity'),
      homeVariable: 'ANTIGRAVITY_HOME',
      sessionIdSchema: uuidSchema,
      separateInstructions: true,
      models: antigravityModels,
      checkSession: checkAntigravity,
      deleteSession: (profile, id) => deleteAntigravityNativeSession(profile, id),
      run: runAntigravityTurn,
      preview: previewAntigravity,
    },
    createCliAdapter(
      {
        id: 'codex',
        label: 'Codex',
        defaultCommand: 'codex',
        defaultHome: '.codex',
        homeVariable: 'CODEX_HOME',
        sessionIdSchema: uuidSchema,
        modelOptions: { provider: 'optional' },
        separateInstructions: false,
        models: codexModels,
        checkSession: checkCodex,
        deleteSession: deleteCodexNativeSession,
        preview: previewCodex,
      },
      {
        args: ({ sessionId, permissionMode, model }) => [
          'exec',
          ...(sessionId ? ['resume'] : []),
          '--json',
          '--skip-git-repo-check',
          '-c',
          `sandbox_mode="${codexSandboxMode(permissionMode)}"`,
          '-c',
          'approval_policy="never"',
          ...(model?.provider ? ['-c', 'model_provider=' + JSON.stringify(model.provider)] : []),
          ...(model?.model ? ['--model', model.model] : []),
          ...(model?.reasoningEffort ? ['-c', 'model_reasoning_effort=' + JSON.stringify(model.reasoningEffort)] : []),
          ...(sessionId ? [sessionId] : []),
          '-',
        ],
        event: row => {
          const item = record(row.item)
          return {
            session: row.type === 'thread.started' ? row.thread_id : undefined,
            done: row.type === 'turn.completed',
            failed: row.type === 'turn.failed',
            diagnostic:
              row.type === 'error'
                ? row.message
                : row.type === 'turn.failed'
                  ? record(row.error)?.message
                  : undefined,
            output: row.type === 'item.completed' && item?.type === 'agent_message' ? item.text : undefined,
          }
        },
      },
    ),
    createCliAdapter(
      {
        id: 'claude',
        label: 'Claude Code',
        defaultCommand: 'claude',
        defaultHome: '.claude',
        homeVariable: 'CLAUDE_CONFIG_DIR',
        sessionIdSchema: uuidSchema,
        separateInstructions: true,
        models: claudeModels,
        checkSession: checkClaude,
        deleteSession: deleteClaudeNativeSession,
        preview: previewClaude,
      },
      {
        args: async ({ sessionId, permissionMode, profile, model, instructions }) => [
          '--print',
          '--output-format',
          'stream-json',
          '--verbose',
          ...claudePermissionFlags(permissionMode),
          ...(await claudePromptFlags(profile.command, instructions)),
          ...(model?.model ? ['--model', model.model] : []),
          ...(model?.reasoningEffort ? ['--effort', model.reasoningEffort] : []),
          ...(sessionId ? ['--resume', sessionId] : []),
        ],
        event: row => ({
          session: row.session_id,
          ...(row.type === 'result'
            ? {
                done: row.subtype === 'success',
                failed: row.is_error === true,
                output: row.result,
              }
            : {}),
        }),
      },
    ),
    createCliAdapter(
      {
        id: 'dsh',
        label: 'DSH',
        defaultCommand: 'dsh',
        defaultHome: '.dsh',
        homeVariable: 'DSH_HOME',
        sessionIdSchema: NativeSessionIdSchema,
        modelOptions: { provider: 'required' },
        separateInstructions: true,
        models: dshModels,
        checkSession: async (profile, id, directory) => {
          await dshHistory(profile, id, directory, false, false)
        },
        deleteSession: deleteDshNativeSession,
        preview: dshHistory,
      },
      {
        args: ({ sessionId }, patchPath) => [
          '--profile',
          'headless',
          ...(patchPath ? ['--patch', patchPath] : []),
          '--json',
          ...(sessionId ? ['--session-id', sessionId] : []),
          '-',
        ],
        modelPatch: model => ({ id: 'agent-default-model', config: model }),
        systemPromptPlugin: dshInstructionsPlugin,
        environment: permission => ({ DSH_PERMISSION_MODE: dshPermissionEnv(permission) }),
        event: row => ({
          session: row.type === 'session' ? row.sessionId : undefined,
          done: row.type === 'final',
          output: row.type === 'final' ? row.text : undefined,
        }),
      },
    ),
  ])
}
