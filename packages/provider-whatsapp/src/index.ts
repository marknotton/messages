import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import makeWASocket, {
  Browsers,
  getContentType,
  jidNormalizedUser,
  makeCacheableSignalKeyStore,
  normalizeMessageContent,
  type WAMessage,
  type WASocket
} from 'baileys'
import type { Logger } from 'pino'
import { loadKey, onClose, type MessagingProvider, type ProviderEvents, type ProviderStatus } from '@messages/core'
import { openAuthStore } from './auth-store.ts'
import { createSpool } from './spool.ts'

export interface WhatsAppOptions {
  dataDir: string
  keyFile: string
  logger: Logger
}

export function createWhatsAppProvider({ dataDir, keyFile, logger }: WhatsAppOptions) {
  const authPath = join(dataDir, 'auth', 'auth.db')
  const key = loadKey(keyFile, { create: true })
  const auth = openAuthStore(authPath, key)
  const spool = createSpool(join(dataDir, 'spool', 'events.jsonl.enc'), key)
  const events = new EventEmitter()

  let sock: WASocket | undefined
  let status: ProviderStatus = 'stopped'
  let attempt = 0
  let timer: NodeJS.Timeout | undefined
  let closing = false

  const setStatus = (next: ProviderStatus, detail?: string) => {
    status = next
    events.emit('status', next, detail)
  }

  const isSelf = (jid: string) => {
    const me = auth.state.creds.me
    const chat = jidNormalizedUser(jid)
    return [me?.id, me?.lid].some((own) => own && jidNormalizedUser(own) === chat)
  }

  const describe = (message: WAMessage) => ({
    provider: 'whatsapp',
    id: message.key.id ?? '',
    chatId: message.key.remoteJid ?? '',
    fromMe: Boolean(message.key.fromMe),
    isSelfChat: isSelf(message.key.remoteJid ?? ''),
    type: getContentType(normalizeMessageContent(message.message)) ?? 'unknown',
    sentAt: Number(message.messageTimestamp ?? 0) * 1000
  })

  const connect = async () => {
    closing = false
    setStatus('connecting')

    const socket = makeWASocket({
      auth: {
        creds: auth.state.creds,
        keys: makeCacheableSignalKeyStore(auth.state.keys, logger)
      },
      logger,
      // Identifying as a desktop app asks the phone for more history
      browser: Browsers.macOS('Desktop'),
      syncFullHistory: true,
      // Otherwise the phone stops showing notifications
      markOnlineOnConnect: false
    })
    sock = socket

    socket.ev.on('creds.update', auth.saveCreds)

    socket.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
      if (qr) {
        setStatus('pairing')
        events.emit('qr', qr)
      }
      if (connection === 'open') {
        attempt = 0
        setStatus('connected')
      }
      if (connection !== 'close' || closing) return

      const code = (lastDisconnect?.error as any)?.output?.statusCode
      const next = onClose({ code, paired: Boolean(auth.state.creds.me), attempt })
      if (next.action === 'stop') return setStatus(next.status, `${next.reason} (code ${code})`)

      if (next.delayMs) attempt += 1
      setStatus('connecting', `closed with code ${code}, retrying in ${Math.round(next.delayMs / 1000)}s`)
      timer = setTimeout(connect, next.delayMs)
    })

    socket.ev.on('messages.upsert', (payload) => {
      spool('messages.upsert', payload)
      for (const message of payload.messages) events.emit('message', describe(message))
    })

    socket.ev.on('messaging-history.set', (payload) => {
      spool('messaging-history.set', payload)
      events.emit('history', {
        chats: payload.chats.length,
        contacts: payload.contacts.length,
        messages: payload.messages.length,
        progress: payload.progress ?? null
      })
    })
  }

  const disconnect = async () => {
    closing = true
    clearTimeout(timer)
    sock?.end(undefined)
    setStatus('stopped')
  }

  return {
    id: 'whatsapp',
    connect,
    disconnect,
    // Unlinks the device on the phone and deletes the stored session
    logout: async () => {
      closing = true
      clearTimeout(timer)
      await sock?.logout()
      auth.wipe()
      setStatus('needs_pairing')
    },
    // Deletes the local session only, for when WhatsApp has already dropped it
    reset: () => auth.wipe(),
    status: () => status,
    on: <E extends keyof ProviderEvents>(event: E, listener: ProviderEvents[E]) => {
      events.on(event, listener)
    }
  } satisfies MessagingProvider & { reset: () => void }
}
