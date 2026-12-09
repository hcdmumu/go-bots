import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { LOG_RETENTION_DAYS } from '../bot/store.ts'
import { FEISHU_SETUP_GUIDE } from '../feishu/permissions.ts'
import type { BotRuntime, RuntimeEvent } from '../runtime/engine.ts'
import { BoundSessionSchema, HarnessProviderSchema } from '../shared/types.ts'

const MAX_BODY_BYTES = 2 * 1024 * 1024

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  const payload = JSON.stringify(data)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(payload)
}

function sendError(res: ServerResponse, status: number, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error)
  sendJson(res, status, { error: message })
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buf.length
    if (size > MAX_BODY_BYTES) throw new Error('Request body too large')
    chunks.push(buf)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  return JSON.parse(raw)
}

function resolveWebBundlePath(): string {
  const here = dirname(fileURLToPath(import.meta.url))
  const inLib = resolve(here, 'web.js')
  if (existsSync(inLib)) return inLib
  const fromSrc = resolve(here, '../../lib/web.js')
  if (existsSync(fromSrc)) return fromSrc
  return inLib
}

const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#10b981"/>
      <stop offset="100%" stop-color="#047857"/>
    </linearGradient>
  </defs>
  <rect x="2" y="2" width="60" height="60" rx="16" fill="url(#bg)"/>
  <line x1="32" y1="12" x2="32" y2="20" stroke="#ffffff" stroke-width="4" stroke-linecap="round"/>
  <circle cx="32" cy="11" r="3.8" fill="#d1fae5"/>
  <rect x="14" y="20" width="36" height="28" rx="9" fill="none" stroke="#ffffff" stroke-width="4"/>
  <line x1="8" y1="31" x2="14" y2="31" stroke="#ffffff" stroke-width="4" stroke-linecap="round"/>
  <line x1="50" y1="31" x2="56" y2="31" stroke="#ffffff" stroke-width="4" stroke-linecap="round"/>
  <circle cx="25" cy="33" r="3.4" fill="#ffffff"/>
  <circle cx="39" cy="33" r="3.4" fill="#ffffff"/>
  <line x1="25" y1="41.5" x2="39" y2="41.5" stroke="#d1fae5" stroke-width="3.2" stroke-linecap="round"/>
</svg>
`

const INDEX_HTML = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <link rel="icon" type="image/svg+xml" href="/favicon.svg?v=2" />
    <title>go-bots</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/assets/web.js"></script>
  </body>
</html>
`

export interface HttpServerHandle {
  server: Server
  url: string
  port: number
  close(): Promise<void>
}

export async function startHttpServer(
  runtime: BotRuntime,
  options?: { host?: string; port?: number },
): Promise<HttpServerHandle> {
  const host = options?.host ?? '127.0.0.1'
  const preferredPort = options?.port ?? (Number(process.env.GO_BOTS_PORT) || 47900)
  const sseClients = new Set<ServerResponse>()

  const onRuntimeEvent = (event: RuntimeEvent) => {
    const chunk = `event: ${event.type}\ndata: ${JSON.stringify(event.payload ?? {})}\n\n`
    for (const res of sseClients) {
      res.write(chunk)
    }
  }
  runtime.on('event', onRuntimeEvent)

  const server = createServer(async (req, res) => {
    try {
      const method = req.method ?? 'GET'
      const parsedUrl = new URL(req.url ?? '/', `http://${req.headers.host || '127.0.0.1'}`)
      const pathname = parsedUrl.pathname

      if (pathname === '/api/events' && method === 'GET') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
        })
        res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`)
        sseClients.add(res)
        const heartbeat = setInterval(() => {
          res.write(': ping\n\n')
        }, 25_000)
        req.once('close', () => {
          clearInterval(heartbeat)
          sseClients.delete(res)
        })
        return
      }

      if (pathname.startsWith('/api/')) {
        await handleApi(runtime, method, pathname, parsedUrl, req, res)
        return
      }

      if ((pathname === '/favicon.svg' || pathname === '/favicon.ico') && method === 'GET') {
        res.writeHead(200, {
          'content-type': 'image/svg+xml; charset=utf-8',
          'cache-control': 'public, max-age=86400',
        })
        res.end(FAVICON_SVG)
        return
      }

      if (pathname === '/assets/web.js' && method === 'GET') {
        const bundlePath = resolveWebBundlePath()
        if (!existsSync(bundlePath)) {
          res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' })
          res.end('Web UI bundle not built yet. Run `pnpm build` first.')
          return
        }
        const js = await readFile(bundlePath)
        res.writeHead(200, {
          'content-type': 'application/javascript; charset=utf-8',
          'cache-control': 'no-cache',
        })
        res.end(js)
        return
      }

      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' })
      res.end(INDEX_HTML)
    } catch (error) {
      if (!res.headersSent) {
        sendError(res, 500, error)
      }
    }
  })

  await new Promise<void>((resolveListen, rejectListen) => {
    const onError = (error: NodeJS.ErrnoException) => {
      if (error.code === 'EADDRINUSE' && options?.port === undefined) {
        server.removeListener('error', onError)
        server.listen(0, host, () => resolveListen())
      } else {
        rejectListen(error)
      }
    }
    server.once('error', onError)
    server.listen(preferredPort, host, () => {
      server.removeListener('error', onError)
      resolveListen()
    })
  })

  const address = server.address() as AddressInfo
  const url = `http://${host}:${address.port}`

  return {
    server,
    url,
    port: address.port,
    async close() {
      runtime.off('event', onRuntimeEvent)
      for (const client of sseClients) client.end()
      sseClients.clear()
      await new Promise<void>(resolveClose => server.close(() => resolveClose()))
    },
  }
}

async function handleApi(
  runtime: BotRuntime,
  method: string,
  pathname: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  try {
    // --- Meta & Docs ---
    if (pathname === '/api/meta' && method === 'GET') {
      sendJson(res, 200, {
        dataDir: runtime.paths.dataDir,
        botsDir: runtime.paths.botsDir,
        docsDir: runtime.paths.docsDir,
        logRetentionDays: LOG_RETENTION_DAYS,
        harnesses: runtime.listHarnesses(),
        larkCli: runtime.connectors.larkCliStatus(),
        feishuGuide: FEISHU_SETUP_GUIDE,
      })
      return
    }

    if (pathname === '/api/docs' && method === 'GET') {
      const files = (await readdir(runtime.paths.docsDir).catch(() => []))
        .filter(name => name.endsWith('.md'))
        .sort((a, b) => (a === 'README.md' ? -1 : b === 'README.md' ? 1 : a.localeCompare(b)))
      sendJson(res, 200, { docsDir: runtime.paths.docsDir, files })
      return
    }

    const docMatch = /^\/api\/docs\/([^/]+)$/.exec(pathname)
    if (docMatch && method === 'GET') {
      const name = decodeURIComponent(docMatch[1]!)
      if (!/^[a-zA-Z0-9._-]+\.md$/.test(name)) {
        sendError(res, 400, 'Invalid doc file name')
        return
      }
      const content = await readFile(join(runtime.paths.docsDir, name), 'utf8')
      sendJson(res, 200, { name, content })
      return
    }

    // --- Bots ---
    if (pathname === '/api/bots' && method === 'GET') {
      sendJson(res, 200, { bots: await runtime.listBotSummaries() })
      return
    }
    if (pathname === '/api/bots' && method === 'POST') {
      const body = await readJsonBody(req)
      const created = await runtime.createBot(body as never)
      sendJson(res, 201, { bot: created })
      return
    }

    const botMatch = /^\/api\/bots\/([^/]+)$/.exec(pathname)
    if (botMatch) {
      const botId = decodeURIComponent(botMatch[1]!)
      if (method === 'GET') {
        const bot = await runtime.getBotSummary(botId)
        if (!bot) return sendError(res, 404, 'Bot not found')
        sendJson(res, 200, { bot })
        return
      }
      if (method === 'PATCH') {
        const body = await readJsonBody(req)
        const bot = await runtime.updateBot(botId, body as never)
        sendJson(res, 200, { bot })
        return
      }
      if (method === 'DELETE') {
        await runtime.deleteBot(botId)
        sendJson(res, 200, { ok: true })
        return
      }
    }

    // --- Bot Files ---
    const botFilesMatch = /^\/api\/bots\/([^/]+)\/files$/.exec(pathname)
    if (botFilesMatch && method === 'GET') {
      const botId = decodeURIComponent(botFilesMatch[1]!)
      sendJson(res, 200, { files: await runtime.workspaces.listFiles(botId) })
      return
    }

    const botFileMatch = /^\/api\/bots\/([^/]+)\/file$/.exec(pathname)
    if (botFileMatch) {
      const botId = decodeURIComponent(botFileMatch[1]!)
      if (method === 'GET') {
        const filePath = url.searchParams.get('path') ?? ''
        if (!filePath) return sendError(res, 400, 'Missing path query parameter')
        sendJson(res, 200, await runtime.workspaces.readBotFile(botId, filePath))
        return
      }
      if (method === 'PUT') {
        const body = z.object({ path: z.string().min(1), content: z.string() }).parse(await readJsonBody(req))
        sendJson(res, 200, await runtime.workspaces.writeBotFile(botId, body.path, body.content))
        return
      }
      if (method === 'DELETE') {
        const filePath = url.searchParams.get('path') ?? ''
        if (!filePath) return sendError(res, 400, 'Missing path query parameter')
        await runtime.workspaces.deleteBotFile(botId, filePath)
        sendJson(res, 200, { ok: true })
        return
      }
    }

    // --- Bot Sessions ---
    const botSessionsMatch = /^\/api\/bots\/([^/]+)\/sessions$/.exec(pathname)
    if (botSessionsMatch && method === 'GET') {
      const botId = decodeURIComponent(botSessionsMatch[1]!)
      const search = url.searchParams.get('search') ?? undefined
      const status = url.searchParams.get('status') ?? undefined
      const page = Number(url.searchParams.get('page') ?? 1)
      const pageSize = Number(url.searchParams.get('pageSize') ?? 20)
      sendJson(res, 200, runtime.listBotSessionsPage(botId, { search, status, page, pageSize }))
      return
    }

    const sessionDetailMatch = /^\/api\/sessions\/([^/]+)$/.exec(pathname)
    if (sessionDetailMatch) {
      const sessionId = decodeURIComponent(sessionDetailMatch[1]!)
      if (method === 'GET') {
        const includeNative = url.searchParams.get('includeNative') === 'true'
        const detail = await runtime.getSessionDetail(sessionId, { includeNative })
        if (!detail) return sendError(res, 404, 'Session not found')
        sendJson(res, 200, detail)
        return
      }
      if (method === 'DELETE') {
        const deleteNative = url.searchParams.get('deleteNative') === 'true'
        const result = await runtime.deleteSession(sessionId, { deleteNative })
        if (!result.deleted) return sendError(res, 404, 'Session not found')
        sendJson(res, 200, {
          ok: true,
          nativeDeleted: result.nativeDeleted,
          deletedPaths: result.deletedPaths,
          ...(result.warning ? { warning: result.warning } : {}),
        })
        return
      }
    }

    const sessionStopMatch = /^\/api\/sessions\/([^/]+)\/stop$/.exec(pathname)
    if (sessionStopMatch && method === 'POST') {
      const sessionId = decodeURIComponent(sessionStopMatch[1]!)
      sendJson(res, 200, { stopped: runtime.stopSession(sessionId) })
      return
    }

    const sessionResyncMatch = /^\/api\/sessions\/([^/]+)\/resync-context$/.exec(pathname)
    if (sessionResyncMatch && method === 'POST') {
      const sessionId = decodeURIComponent(sessionResyncMatch[1]!)
      const ok = runtime.resyncSessionContext(sessionId)
      if (!ok) return sendError(res, 404, 'Session not found')
      sendJson(res, 200, { ok: true })
      return
    }

    // --- Harnesses ---
    if (pathname === '/api/harnesses/models' && method === 'POST') {
      const body = z
        .object({
          provider: HarnessProviderSchema,
          command: z.string().optional(),
          home: z.string().optional(),
          modelProvider: z.string().optional(),
        })
        .parse(await readJsonBody(req))
      const catalog = await runtime.listHarnessModels(body.provider, body)
      sendJson(res, 200, catalog)
      return
    }

    if (pathname === '/api/harnesses/validate-session' && method === 'POST') {
      const bound = BoundSessionSchema.parse(await readJsonBody(req))
      const result = await runtime.validateBoundSession(bound)
      sendJson(res, 200, result)
      return
    }

    if (pathname === '/api/harnesses/antigravity/projects' && method === 'GET') {
      const projects = await runtime.listAntigravityProjects()
      sendJson(res, 200, { projects })
      return
    }

    // --- Feishu Connectors ---
    if (pathname === '/api/connectors' && method === 'GET') {
      sendJson(res, 200, { connectors: await runtime.listConnectors() })
      return
    }

    if (pathname === '/api/connectors/managed' && method === 'POST') {
      const body = z
        .object({
          name: z.string().trim().min(1),
          appId: z.string().trim().min(1),
          appSecret: z.string().trim().min(1),
          brand: z.enum(['feishu', 'lark']).optional(),
        })
        .parse(await readJsonBody(req))
      const connector = await runtime.createManagedConnector(body)
      sendJson(res, 201, { connector })
      return
    }

    if (pathname === '/api/connectors/import' && method === 'POST') {
      const body = z
        .object({
          name: z.string().trim().optional(),
          cli: z.string().trim().min(1),
        })
        .parse(await readJsonBody(req))
      const connector = await runtime.importExistingConnector(body)
      sendJson(res, 201, { connector })
      return
    }

    const connectorMatch = /^\/api\/connectors\/([^/]+)$/.exec(pathname)
    if (connectorMatch && method === 'DELETE') {
      await runtime.deleteConnector(decodeURIComponent(connectorMatch[1]!))
      sendJson(res, 200, { ok: true })
      return
    }

    const connectorChatsMatch = /^\/api\/connectors\/([^/]+)\/chats$/.exec(pathname)
    if (connectorChatsMatch && method === 'GET') {
      const chats = await runtime.fetchConnectorChats(decodeURIComponent(connectorChatsMatch[1]!))
      sendJson(res, 200, { chats })
      return
    }

    const connectorMembersMatch = /^\/api\/connectors\/([^/]+)\/chats\/([^/]+)\/members$/.exec(pathname)
    if (connectorMembersMatch && method === 'GET') {
      const members = await runtime.fetchConnectorChatMembers(
        decodeURIComponent(connectorMembersMatch[1]!),
        decodeURIComponent(connectorMembersMatch[2]!),
      )
      sendJson(res, 200, { members })
      return
    }

    const setupStartMatch = /^\/api\/connectors\/([^/]+)\/setup-listen\/start$/.exec(pathname)
    if (setupStartMatch && method === 'POST') {
      await runtime.startConnectorSetupListener(decodeURIComponent(setupStartMatch[1]!))
      sendJson(res, 200, { ok: true })
      return
    }

    const setupStopMatch = /^\/api\/connectors\/([^/]+)\/setup-listen\/stop$/.exec(pathname)
    if (setupStopMatch && method === 'POST') {
      await runtime.stopConnectorSetupListener(decodeURIComponent(setupStopMatch[1]!))
      sendJson(res, 200, { ok: true })
      return
    }

    const connectorOwnerMatch = /^\/api\/connectors\/([^/]+)\/owner$/.exec(pathname)
    if (connectorOwnerMatch && method === 'PATCH') {
      const body = z
        .object({
          openId: z.string().nullable(),
          name: z.string().nullable().optional(),
        })
        .parse(await readJsonBody(req))
      const connector = await runtime.updateConnectorOwner(
        decodeURIComponent(connectorOwnerMatch[1]!),
        body.openId,
        body.name,
      )
      sendJson(res, 200, { connector })
      return
    }

    // --- Logs ---
    if (pathname === '/api/logs' && method === 'GET') {
      const botId = url.searchParams.get('botId') ?? undefined
      const connectorId = url.searchParams.get('connectorId') ?? undefined
      const level = url.searchParams.get('level') ?? undefined
      const search = url.searchParams.get('search') ?? undefined
      const limit = Number(url.searchParams.get('limit') ?? 200)
      sendJson(res, 200, {
        retentionDays: LOG_RETENTION_DAYS,
        logs: runtime.store.listLogs({ botId, connectorId, level, search, limit }),
      })
      return
    }

    if (pathname === '/api/logs' && method === 'DELETE') {
      runtime.store.clearLogs()
      sendJson(res, 200, { ok: true })
      return
    }

    sendError(res, 404, `Not found: ${method} ${pathname}`)
  } catch (error) {
    const status = error instanceof z.ZodError ? 400 : 400
    sendError(res, status, error)
  }
}
