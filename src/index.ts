#!/usr/bin/env node
import { resolveAppPaths } from './infra/paths.ts'
import { BotRuntime } from './runtime/engine.ts'
import { startHttpServer } from './server/http.ts'

function parseArgs(argv: string[]): { port?: number; host?: string; dataDir?: string } {
  const result: { port?: number; host?: string; dataDir?: string } = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if ((arg === '--port' || arg === '-p') && argv[i + 1]) {
      result.port = Number(argv[++i])
    } else if (arg === '--host' && argv[i + 1]) {
      result.host = argv[++i]
    } else if (arg === '--data-dir' && argv[i + 1]) {
      result.dataDir = argv[++i]
    }
  }
  return result
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const paths = resolveAppPaths(args.dataDir)
  const runtime = new BotRuntime(paths)
  await runtime.start()

  const http = await startHttpServer(runtime, {
    host: args.host,
    port: args.port,
  })

  console.log(`go-bots is running at ${http.url}`)
  console.log(`Data directory: ${paths.dataDir}`)
  console.log(`Docs directory: ${paths.docsDir}`)

  let shuttingDown = false
  const shutdown = async () => {
    if (shuttingDown) return
    shuttingDown = true
    console.log('\nShutting down go-bots...')
    await http.close()
    await runtime.stop()
    process.exit(0)
  }

  process.once('SIGINT', () => void shutdown())
  process.once('SIGTERM', () => void shutdown())
}

void main().catch(error => {
  console.error(error)
  process.exit(1)
})
