import { join, resolve } from 'node:path'
import pino from 'pino'
import { createWhatsAppProvider } from '@messages/provider-whatsapp'
import { startStatusPage, type PageState } from './status-page.ts'

process.umask(0o077)

const root = resolve(import.meta.dirname, '../../..')
const dataDir = process.env.DATA_DIR ?? join(root, 'data')
const keyFile = process.env.AUTH_KEY_FILE ?? join(root, 'secrets', 'auth_key')
const port = Number(process.env.STATUS_PORT ?? 8788)
const command = process.argv[2]

const log = pino({ base: undefined })
// Baileys can log payloads at lower levels, keep it quiet
const libraryLog = pino({ level: process.env.BAILEYS_LOG_LEVEL ?? 'silent' })

const state: PageState = {
  status: 'starting',
  detail: '',
  qr: null,
  live: 0,
  history: { chats: 0, contacts: 0, messages: 0, progress: null }
}

// Taken first so nothing touches the session while another worker is running
await startStatusPage(port, state).catch((error) => {
  log.error(error.code === 'EADDRINUSE' ? `Port ${port} is busy, is the worker already running?` : error.message)
  process.exit(1)
})

const provider = createWhatsAppProvider({ dataDir, keyFile, logger: libraryLog })

if (command === '--reset') {
  provider.reset()
  log.info('Stored session deleted. Also remove the device on your phone if it is still listed.')
  process.exit(0)
}

provider.on('status', async (status, detail) => {
  state.status = status
  state.detail = detail ?? ''
  log.info({ status, detail }, 'status')

  if (status === 'connected' && command === '--logout') {
    await provider.logout()
    log.info('Unlinked and session deleted')
    process.exit(0)
  }
})

provider.on('qr', (qr) => {
  state.qr = qr
  log.info(`Scan the QR at http://127.0.0.1:${port}`)
})

// Metadata only, never message bodies
provider.on('message', (message) => {
  state.live += 1
  log.info({ id: message.id, type: message.type, fromMe: message.fromMe, selfChat: message.isSelfChat }, 'message')
})

provider.on('history', (batch) => {
  state.history.chats += batch.chats
  state.history.contacts += batch.contacts
  state.history.messages += batch.messages
  state.history.progress = batch.progress
  log.info(batch, 'history')
})

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, async () => {
    await provider.disconnect()
    process.exit(0)
  })
}

await provider.connect()
