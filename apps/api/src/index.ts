import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import pino from 'pino'
import { backup, loadPassword, openDb } from '@messages/core'
import { createApi } from './server.ts'

process.umask(0o077)

const root = resolve(import.meta.dirname, '../../..')
const dataDir = process.env.DATA_DIR ?? join(root, 'data')
const backupDir = process.env.BACKUP_DIR ?? join(root, 'backups')
const port = Number(process.env.API_PORT ?? 8787)
// Loopback unless told otherwise. Docker sets 0.0.0.0 and maps the port
const host = process.env.API_HOST ?? '127.0.0.1'
const passphraseFile = process.env.BACKUP_PASSPHRASE_FILE

const log = pino({ base: undefined })
const db = openDb(join(dataDir, 'db', 'messages.db'))
const backupPassphrase = passphraseFile && existsSync(passphraseFile) ? readFileSync(passphraseFile, 'utf8').trim() : undefined

const { server } = createApi({
  db,
  dataDir,
  backupDir,
  backupPassphrase,
  webDir: join(root, 'apps/web/dist'),
  password: loadPassword(process.env.ADMIN_PASSWORD_FILE ?? join(root, 'secrets', 'admin_password'))
})

const nightly = async () => {
  if (!backupPassphrase) return
  const newest = existsSync(backupDir)
    ? Math.max(0, ...readdirSync(backupDir).filter((f) => f.endsWith('.db.enc')).map((f) => statSync(join(backupDir, f)).mtimeMs))
    : 0
  if (Date.now() - newest > 86_400_000) log.info({ file: await backup(db, backupDir, backupPassphrase) }, 'backup written')
}
const check = () => nightly().catch((error) => log.error(error.message, 'backup failed'))
setInterval(check, 3_600_000)

server.listen(port, host, () => {
  log.info(`API and web UI on http://${host}:${port}`)
  check()
})

for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => process.exit(0))
