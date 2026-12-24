import { join, resolve } from 'node:path'
import { loadPassword, openDb } from '@messages/core'
import { createGateway } from './gateway.ts'

process.umask(0o077)

const root = resolve(import.meta.dirname, '../../..')
const port = Number(process.env.MCP_PORT ?? 8789)
const host = process.env.MCP_HOST ?? '127.0.0.1'

const server = createGateway({
  db: openDb(join(process.env.DATA_DIR ?? join(root, 'data'), 'db', 'messages.db')),
  apiUrl: process.env.MESSAGES_URL ?? 'http://127.0.0.1:8787',
  publicUrl: process.env.MCP_PUBLIC_URL || `http://127.0.0.1:${port}`,
  password: loadPassword(process.env.ADMIN_PASSWORD_FILE ?? join(root, 'secrets', 'admin_password'))
})
server.listen(port, host, () => console.log(`MCP on http://${host}:${port}/mcp`))

for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => process.exit(0))
