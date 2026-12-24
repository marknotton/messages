import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import pino from 'pino'
import {
  all, audit, checkPolicy, createArchive, emit, openDb, run, setState, type ProviderStatus
} from '@messages/core'
import { createWhatsAppProvider, importSpool } from '@messages/provider-whatsapp'

process.umask(0o077)

const root = resolve(import.meta.dirname, '../../..')
const dataDir = process.env.DATA_DIR ?? join(root, 'data')
const keyFile = process.env.AUTH_KEY_FILE ?? join(root, 'secrets', 'auth_key')

const log = pino({ base: undefined })
// Baileys can log payloads at lower levels, keep it quiet
const libraryLog = pino({ level: process.env.BAILEYS_LOG_LEVEL ?? 'silent' })

const db = openDb(join(dataDir, 'db', 'messages.db'))

// Held for the life of the process and released by the OS if it dies.
// Two workers on one session would knock each other off
const lock = new DatabaseSync(join(dataDir, 'db', 'worker.lock'))
try {
  lock.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE')
} catch {
  log.error('another worker is already running')
  process.exit(1)
}

const provider = createWhatsAppProvider({
  dataDir,
  keyFile,
  logger: libraryLog,
  mediaMaxBytes: Number(process.env.MEDIA_MAX_MB ?? 25) * 1_000_000
})
const archive = createArchive(db, provider.id)

const linkIds = async () => {
  const pairs = await provider.resolveIds(archive.unlinkedLids())
  for (const [lid, phone] of pairs) archive.link(lid, phone)
}

let linkTimer: NodeJS.Timeout | undefined
const linkSoon = () => {
  clearTimeout(linkTimer)
  linkTimer = setTimeout(() => linkIds().catch((error) => log.error(error.message)), 3000)
}

provider.on('self', (ids) => archive.setSelf(ids))

provider.on('changes', (changes) => {
  try {
    archive.apply(changes)
  } catch (error) {
    // One bad change shouldn't lose the rest of the batch
    log.error({ error: (error as Error).message }, 'batch failed, retrying one at a time')
    for (const change of changes) {
      try {
        archive.apply([change])
      } catch (single) {
        log.error({ kind: change.kind, error: (single as Error).message }, 'change skipped')
      }
    }
  }
  setState(db, 'last_sync_at', String(Date.now()))
  linkSoon()
})

provider.on('status', (status: ProviderStatus, detail = '') => {
  setState(db, 'status', status)
  setState(db, 'detail', detail)
  if (status !== 'pairing') setState(db, 'qr', '')
  emit(db, status === 'needs_pairing' ? 'connection.needs_pairing' : 'connection.status', { status, detail })
  log.info({ status, detail }, 'status')
})

provider.on('qr', (qr) => {
  setState(db, 'qr', qr)
  log.info('QR ready, open the web UI to scan it')
})

// Anything left mid-send when the process died may or may not have gone. Never retry it blindly
run(db, "UPDATE outbox SET state = 'failed', error = 'interrupted, check your phone before retrying' WHERE state = 'sending'")

let busy = false
const sendApproved = async () => {
  // "Send" shouldn't mean "send whenever we next get online", days later
  run(db, "UPDATE outbox SET state = 'failed', error = 'not connected in time, draft it again' WHERE state = 'approved' AND confirmed_at < ?",
    Date.now() - 10 * 60_000)
  if (busy || provider.status() !== 'connected') return
  busy = true
  try {
    for (const send of all<{ id: number, conversation_id: number, body: string, requested_by: string }>(db,
      "SELECT * FROM outbox WHERE state = 'approved' ORDER BY id")) {
      try {
        // Settings may have changed since it was confirmed
        const conversation = checkPolicy(db, send.conversation_id)
        const messageId = provider.newMessageId()
        run(db, "UPDATE outbox SET state = 'sending', provider_msg_id = ? WHERE id = ?", messageId, send.id)
        await provider.sendText(conversation.chatId, send.body, messageId)
        run(db, "UPDATE outbox SET state = 'sent', sent_at = ? WHERE id = ?", Date.now(), send.id)
        audit(db, send.requested_by, 'send.sent', `send:${send.id}`)
        emit(db, 'send.completed', { sendId: send.id, state: 'sent' })
      } catch (error) {
        run(db, "UPDATE outbox SET state = 'failed', error = ? WHERE id = ?", (error as Error).message, send.id)
        audit(db, send.requested_by, 'send.failed', `send:${send.id}`, 'error')
        emit(db, 'send.completed', { sendId: send.id, state: 'failed' })
      }
    }
  } finally {
    busy = false
  }
}

const runCommands = async () => {
  for (const command of all<{ id: number, name: string }>(db, 'SELECT id, name FROM commands ORDER BY id')) {
    run(db, 'DELETE FROM commands WHERE id = ?', command.id)
    if (command.name === 'reconnect') {
      await provider.disconnect()
      await provider.connect()
    }
    if (command.name === 'logout') await provider.logout()
  }
}

// The API only talks to the worker through the database
setInterval(() => {
  setState(db, 'heartbeat', String(Date.now()))
  runCommands().then(sendApproved).catch((error) => log.error(error.message))
}, 1000)

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, async () => {
    await provider.disconnect()
    process.exit(0)
  })
}

const imported = importSpool(dataDir, keyFile, archive.apply)
if (imported) log.info(imported, 'imported stage 1 spool')
await provider.connect()
await linkIds()
