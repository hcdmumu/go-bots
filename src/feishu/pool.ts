import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { lockSync } from 'proper-lockfile'
import { z } from 'zod'
import type { IncomingFeishuMessage } from '../bot/scope.ts'
import type { AppPaths } from '../infra/paths.ts'
import { redactSecret } from '../infra/text.ts'
import type { ConnectorRuntimeState, FeishuConnectorConfig } from '../shared/types.ts'
import { runLarkCli } from './connector.ts'
import { parseFeishuEventLine } from './events.ts'

const MESSAGE_EVENT = 'im.message.receive_v1'
const BusStatusSchema = z.object({
  apps: z.array(
    z.object({
      app_id: z.string(),
      consumers: z
        .array(
          z.object({
            event_key: z.string(),
            pid: z.number().int().optional(),
          }),
        )
        .default([]),
    }),
  ),
})

interface ActiveReceiver {
  connector: FeishuConnectorConfig
  controller: AbortController
  promise: Promise<void>
  mode: 'production' | 'setup'
}

export interface FeishuPoolCallbacks {
  onMessage(message: IncomingFeishuMessage): Promise<void>
  onStatusChange(status: ConnectorRuntimeState): void
  onLog(entry: { level: 'info' | 'warn' | 'error'; connectorId: string; message: string }): void
}

export class FeishuReceiverPool {
  private readonly receivers = new Map<string, ActiveReceiver>()
  private readonly states = new Map<string, ConnectorRuntimeState>()
  private readonly boundCounts = new Map<string, number>()

  constructor(
    private readonly paths: AppPaths,
    private readonly callbacks: FeishuPoolCallbacks,
  ) {}

  getStates(): ConnectorRuntimeState[] {
    return [...this.states.values()]
  }

  getState(connectorId: string): ConnectorRuntimeState | undefined {
    return this.states.get(connectorId)
  }

  private setState(
    connectorId: string,
    state: ConnectorRuntimeState['state'],
    detail: string,
    boundActiveBots?: number,
  ): void {
    const next: ConnectorRuntimeState = {
      connectorId,
      state,
      detail,
      boundActiveBots: boundActiveBots ?? this.boundCounts.get(connectorId) ?? 0,
      updatedAt: new Date().toISOString(),
    }
    this.states.set(connectorId, next)
    this.callbacks.onStatusChange(next)
  }

  /** Reconciles running receivers with current connectors and active bot bindings. */
  async reconcile(
    connectors: readonly FeishuConnectorConfig[],
    activeBotCounts: ReadonlyMap<string, number>,
  ): Promise<void> {
    const connectorById = new Map(connectors.map(c => [c.id, c]))

    // Stop receivers for removed connectors or connectors with 0 active bots (unless in setup mode).
    for (const [id, receiver] of this.receivers) {
      const exists = connectorById.has(id)
      const count = activeBotCounts.get(id) ?? 0
      if (!exists || (receiver.mode === 'production' && count === 0)) {
        await this.stopReceiver(id)
        if (!exists) this.states.delete(id)
      }
    }

    // Update counts and start receivers where needed.
    for (const connector of connectors) {
      const count = activeBotCounts.get(connector.id) ?? 0
      this.boundCounts.set(connector.id, count)
      const running = this.receivers.get(connector.id)
      if (running) {
        const current = this.states.get(connector.id)
        if (current && current.boundActiveBots !== count) {
          this.setState(connector.id, current.state, current.detail, count)
        }
        continue
      }
      if (count > 0) {
        this.startReceiver(connector, 'production')
      } else {
        this.setState(connector.id, 'idle', '尚未有激活中的 Bot 绑定此飞书机器人', 0)
      }
    }
  }

  /** Starts a temporary 5-minute long-connection listener so Feishu Console lets the user save event settings. */
  async startSetupListener(connector: FeishuConnectorConfig): Promise<void> {
    await this.stopReceiver(connector.id)
    this.startReceiver(connector, 'setup')
  }

  async stopSetupListener(connectorId: string): Promise<void> {
    const running = this.receivers.get(connectorId)
    if (running?.mode === 'setup') {
      await this.stopReceiver(connectorId)
      this.setState(connectorId, 'idle', '临时长连接已停止')
    }
  }

  async stopAll(): Promise<void> {
    const ids = [...this.receivers.keys()]
    await Promise.allSettled(ids.map(id => this.stopReceiver(id)))
  }

  private async stopReceiver(connectorId: string): Promise<void> {
    const running = this.receivers.get(connectorId)
    if (!running) return
    running.controller.abort()
    this.receivers.delete(connectorId)
    await running.promise.catch(() => {})
  }

  private startReceiver(connector: FeishuConnectorConfig, mode: 'production' | 'setup'): void {
    const controller = new AbortController()
    const promise = this.runLoop(connector, mode, controller.signal)
    this.receivers.set(connector.id, { connector, controller, promise, mode })
  }

  private async claimLock(connector: FeishuConnectorConfig, onCompromised: (err: Error) => void): Promise<() => void> {
    mkdirSync(this.paths.locksDir, { recursive: true, mode: 0o700 })
    let release: () => void
    try {
      release = lockSync(join(this.paths.locksDir, connector.appId), {
        realpath: false,
        stale: 30_000,
        onCompromised,
      })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ELOCKED') {
        throw new Error(`飞书应用 ${connector.appId} 已在另一个进程中监听`)
      }
      throw error
    }

    try {
      const statusRaw = await runLarkCli(connector.cli, ['event', 'status', '--current', '--json'])
      const status = BusStatusSchema.safeParse(JSON.parse(statusRaw.slice(statusRaw.indexOf('{'))))
      const existing = status.success
        ? status.data.apps
            .find(app => app.app_id === connector.appId)
            ?.consumers.find(item => item.event_key === MESSAGE_EVENT)
        : undefined
      if (existing) {
        throw new Error(
          `飞书应用 ${connector.appId} 已有其他长连接进程占用${existing.pid ? ` (PID ${existing.pid})` : ''}，请先停止旧进程`,
        )
      }
      return release
    } catch (error) {
      release()
      throw error
    }
  }

  private async runLoop(
    connector: FeishuConnectorConfig,
    mode: 'production' | 'setup',
    signal: AbortSignal,
  ): Promise<void> {
    let retryMs = 1500
    while (!signal.aborted) {
      this.setState(connector.id, 'starting', mode === 'setup' ? '正在建立临时长连接…' : '正在建立飞书长连接…')
      let release: (() => void) | undefined
      const loopAbort = new AbortController()
      const combined = AbortSignal.any([signal, loopAbort.signal])
      const began = Date.now()
      try {
        release = await this.claimLock(connector, err => loopAbort.abort(err))
        await this.consumeOnce(connector, mode, combined)
        if (mode === 'setup') {
          this.setState(connector.id, 'idle', '临时长连接已结束')
          break
        }
      } catch (error) {
        if (signal.aborted) break
        const msg = redactSecret(error instanceof Error ? error.message : String(error)) || '飞书长连接异常'
        this.setState(connector.id, 'error', msg)
        this.callbacks.onLog({ level: 'error', connectorId: connector.id, message: msg })
        if (mode === 'setup') break
      } finally {
        if (release) {
          try {
            release()
          } catch {}
        }
      }
      if (signal.aborted) break
      retryMs = Date.now() - began >= 60_000 ? 1500 : Math.min(retryMs * 2, 30_000)
      await delay(retryMs, undefined, { signal }).catch(() => {})
    }
  }

  private async consumeOnce(
    connector: FeishuConnectorConfig,
    mode: 'production' | 'setup',
    signal: AbortSignal,
  ): Promise<void> {
    const args = ['event', 'consume', MESSAGE_EVENT, '--as', 'bot', ...(mode === 'setup' ? ['--timeout', '5m'] : [])]
    const child: ChildProcessWithoutNullStreams = spawn(connector.cli, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
        LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
      },
    })

    const stdout = createInterface({ input: child.stdout })
    const stderr = createInterface({ input: child.stderr })
    let ready = false
    let diagnostic = ''
    let forceKill: ReturnType<typeof setTimeout> | undefined
    let chain = Promise.resolve()

    const stop = () => {
      child.stdin.end()
      child.kill('SIGTERM')
      forceKill ??= setTimeout(() => child.kill('SIGKILL'), 2000)
    }
    child.stdin.on('error', () => {})
    signal.addEventListener('abort', stop, { once: true })
    if (signal.aborted) stop()

    const readyTimer = setTimeout(() => {
      diagnostic = '飞书长连接在 45 秒内未就绪'
      stop()
    }, 45_000)

    stderr.on('line', line => {
      diagnostic = line.slice(0, 1000)
      if (!ready && line.startsWith('[event] ready')) {
        ready = true
        clearTimeout(readyTimer)
        if (mode === 'setup') {
          this.setState(connector.id, 'setup-listening', '临时长连接已就绪，现在可以去飞书后台保存长连接并发布版本')
        } else {
          this.setState(connector.id, 'ready', '长连接已就绪，正在监听飞书消息')
        }
        this.callbacks.onLog({
          level: 'info',
          connectorId: connector.id,
          message: mode === 'setup' ? '临时长连接已就绪' : '飞书长连接已就绪',
        })
      } else if (/error|drop|WARN/i.test(line)) {
        this.callbacks.onLog({ level: 'warn', connectorId: connector.id, message: line.slice(0, 400) })
      }
    })

    stdout.on('line', line => {
      if (mode === 'setup') return
      chain = chain
        .then(async () => {
          if (signal.aborted || !ready) return
          const msg = parseFeishuEventLine(line, connector.id, connector.appId, connector.botOpenId)
          if (!msg) return
          await this.callbacks.onMessage(msg)
        })
        .catch(error => {
          this.callbacks.onLog({
            level: 'error',
            connectorId: connector.id,
            message: `消息分发失败: ${error instanceof Error ? error.message : String(error)}`,
          })
        })
    })

    try {
      await new Promise<void>((resolve, reject) => {
        child.once('error', reject)
        child.once('close', code => {
          if (signal.aborted || (mode === 'setup' && code === 0)) resolve()
          else reject(new Error(`飞书长连接退出 (code=${code}, ready=${ready}): ${diagnostic}`))
        })
      })
    } finally {
      clearTimeout(readyTimer)
      clearTimeout(forceKill)
      signal.removeEventListener('abort', stop)
      stdout.close()
      stderr.close()
      await chain
    }
  }
}
