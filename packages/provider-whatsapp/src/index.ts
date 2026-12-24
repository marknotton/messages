import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import makeWASocket, {
  Browsers,
  downloadMediaMessage,
  generateMessageIDV2,
  jidNormalizedUser,
  makeCacheableSignalKeyStore,
  type proto,
  type WAMessage,
  type WASocket
} from 'baileys'
import type { Logger } from 'pino'
import { loadKey, onClose, type MessagingProvider, type ProviderChange, type ProviderEvents, type ProviderStatus } from '@messages/core'
import { openAuthStore } from './auth-store.ts'
import { normalizeChats, normalizeContacts, normalizeHistory, normalizeMessage, normalizeUpdates, toMillis } from './normalize.ts'

export * from './spool-import.ts'

export interface WhatsAppOptions {
  dataDir: string
  keyFile: string
  logger: Logger
  mediaMaxBytes?: number // 0 turns media downloads off
}

export function createWhatsAppProvider({ dataDir, keyFile, logger, mediaMaxBytes = 25_000_000 }: WhatsAppOptions) {
  const key = loadKey(keyFile, { create: true })
  const auth = openAuthStore(join(dataDir, 'auth', 'auth.db'), key)
  const events = new EventEmitter()
  // WhatsApp can ask for a sent message again if a device failed to decrypt it
  const sent = new Map<string, proto.IMessage>()

  let sock: WASocket | undefined
  let status: ProviderStatus = 'stopped'
  let attempt = 0
  let timer: NodeJS.Timeout | undefined
  let closing = false

  const setStatus = (next: ProviderStatus, detail?: string) => {
    status = next
    events.emit('status', next, detail)
  }

  const emitChanges = (changes: ProviderChange[]) => {
    if (changes.length) events.emit('changes', changes)
  }

  const emitSelf = () => {
    const me = auth.state.creds.me
    const ids = [me?.id, me?.lid].filter(Boolean).map((id) => jidNormalizedUser(id!))
    if (ids.length) events.emit('self', ids)
  }

  const download = async (message: WAMessage, changes: ProviderChange[]) => {
    for (const change of changes) {
      if (change.kind !== 'message' || !change.message.media || !mediaMaxBytes) continue
      if ((change.message.media.size ?? 0) > mediaMaxBytes) continue
      try {
        const file = await downloadMediaMessage(message, 'buffer', {})
        const hash = createHash('sha256').update(file).digest('hex')
        // Extension comes from the sender, keep it boring
        const extension = extname(change.message.media.filename ?? '').match(/^\.[a-z0-9]{1,8}$/i)?.[0]
          ?? `.${change.message.media.mime?.split(/[/;]/)[1]?.replace(/[^a-z0-9]/gi, '').slice(0, 8) || 'bin'}`
        const directory = join(dataDir, 'media', hash.slice(0, 2))
        mkdirSync(directory, { recursive: true, mode: 0o700 })
        writeFileSync(join(directory, hash + extension), file, { mode: 0o600 })
        emitChanges([{ kind: 'media', chatId: change.message.chatId, id: change.message.id, path: join(hash.slice(0, 2), hash + extension) }])
      } catch (error) {
        logger.warn({ error: (error as Error).message }, 'media download failed')
      }
    }
  }

  const connect = async () => {
    closing = false
    emitSelf()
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
      markOnlineOnConnect: false,
      getMessage: async (messageKey) => sent.get(messageKey.id ?? '')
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
        emitSelf()
        setStatus('connected')
        socket.groupFetchAllParticipating()
          .then((groups) => emitChanges(normalizeChats(Object.values(groups))))
          .catch((error) => logger.warn({ error: error.message }, 'group list failed'))
      }
      if (connection !== 'close' || closing) return

      const code = (lastDisconnect?.error as any)?.output?.statusCode
      const next = onClose({ code, paired: Boolean(auth.state.creds.me), attempt })
      if (next.action === 'stop') return setStatus(next.status, `${next.reason} (code ${code})`)

      if (next.delayMs) attempt += 1
      setStatus('connecting', `closed with code ${code}, retrying in ${Math.round(next.delayMs / 1000)}s`)
      timer = setTimeout(connect, next.delayMs)
    })

    socket.ev.on('messaging-history.set', (history) => emitChanges(normalizeHistory(history)))
    socket.ev.on('messages.upsert', async ({ messages, type }) => {
      for (const message of messages) {
        const changes = normalizeMessage(message, type === 'notify' || Boolean(message.key.fromMe))
        emitChanges(changes)
        if (type === 'notify') await download(message, changes)
      }
    })
    socket.ev.on('messages.update', (updates) => emitChanges(normalizeUpdates(updates)))
    socket.ev.on('messages.reaction', (reactions) => emitChanges(reactions.flatMap(({ key: target, reaction }): ProviderChange[] => {
      const from = reaction.key
      const sender = from?.fromMe ? null : from?.participant ?? from?.remoteJid
      if (!target.id || !target.remoteJid) return []
      return [{
        kind: 'reaction',
        chatId: jidNormalizedUser(target.remoteJid),
        id: target.id,
        senderId: sender ? jidNormalizedUser(sender) : null,
        emoji: reaction.text || null,
        at: Date.now()
      }]
    })))
    socket.ev.on('message-receipt.update', (updates) => emitChanges(updates.flatMap(({ key: target, receipt }): ProviderChange[] => {
      if (!target.id || !target.remoteJid || !receipt.userJid) return []
      const [state, at] = receipt.playedTimestamp ? ['played', receipt.playedTimestamp] as const
        : receipt.readTimestamp ? ['read', receipt.readTimestamp] as const
          : ['delivered', receipt.receiptTimestamp] as const
      return [{
        kind: 'receipt',
        chatId: jidNormalizedUser(target.remoteJid),
        id: target.id,
        status: state,
        recipientId: jidNormalizedUser(receipt.userJid),
        at: toMillis(at)
      }]
    })))
    socket.ev.on('contacts.upsert', (contacts) => emitChanges(normalizeContacts(contacts)))
    socket.ev.on('contacts.update', (contacts) => emitChanges(normalizeContacts(contacts)))
    socket.ev.on('chats.upsert', (chats) => emitChanges(normalizeChats(chats)))
    socket.ev.on('groups.update', (groups) => emitChanges(normalizeChats(groups)))
    socket.ev.on('lid-mapping.update', ({ lid, pn }) => emitChanges([{ kind: 'link', id: jidNormalizedUser(pn), altId: jidNormalizedUser(lid) }]))
  }

  return {
    id: 'whatsapp',
    connect,
    disconnect: async () => {
      closing = true
      clearTimeout(timer)
      // A manual reconnect gets the full number of QR rounds again
      attempt = 0
      sock?.end(undefined)
      setStatus('stopped')
    },
    // Unlinks the device on the phone and deletes the stored session
    logout: async () => {
      closing = true
      clearTimeout(timer)
      try {
        await sock?.logout()
      } finally {
        auth.wipe()
        setStatus('needs_pairing')
      }
    },
    status: () => status,
    newMessageId: () => generateMessageIDV2(auth.state.creds.me?.id),
    sendText: async (chatId: string, text: string, messageId: string) => {
      if (!sock || status !== 'connected') throw new Error('not connected')
      const result = await sock.sendMessage(chatId, { text }, { messageId })
      if (result?.message) sent.set(messageId, result.message)
    },
    resolveIds: async (ids: string[]) => {
      const lids = ids.filter((id) => id.endsWith('@lid'))
      const users = lids.map((id) => `${id.split('@')[0]}_reverse`)
      const found = await auth.state.keys.get('lid-mapping', users)
      return lids.flatMap((id, i): [string, string][] => (found[users[i]] ? [[id, `${found[users[i]]}@s.whatsapp.net`]] : []))
    },
    on: <E extends keyof ProviderEvents>(event: E, listener: ProviderEvents[E]) => {
      events.on(event, listener)
    }
  } satisfies MessagingProvider
}
