import { createReadStream, existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve as resolvePath, sep } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import QRCode from 'qrcode'
import { z } from 'zod'
import {
  all, audit, backup, cancelSend, confirmSend, createToken, draftSend, getContext, getConversation, getMessage,
  getSend, getState, importExport, listConversations, listSends, listTokens, one, revokeToken, run, scopes,
  searchMessages, sendingSettings, setSendRule, setTestMode, snapshot, stats, tx, type Db, type Scope
} from '@messages/core'
import { HttpError, send } from './http.ts'

export interface Context {
  db: Db
  dataDir: string
  backupDir: string
  backupPassphrase: string | undefined
  actor: string
  params: Record<string, string>
  query: any
  body: any
  request: IncomingMessage
  response: ServerResponse
}

export interface Route {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  path: string
  scope: Scope
  summary: string
  query?: z.ZodObject
  body?: z.ZodObject
  text?: number // accepts a plain text body up to this many bytes
  handler: (context: Context) => unknown
}

const int = z.coerce.number().int()
// ISO date/time or epoch milliseconds
const time = z.string().transform((value, ctx) => {
  const ms = /^\d+$/.test(value) ? Number(value) : Date.parse(value)
  if (Number.isNaN(ms)) ctx.addIssue({ code: 'custom', message: 'invalid date' })
  return ms
})
const flag = z.enum(['true', 'false']).transform((v) => v === 'true')
const id = (context: Context) => int.positive().parse(context.params.id)

const messageFilter = z.object({
  q: z.string().max(200).optional(),
  phrase: flag.optional(),
  conversationId: int.optional(),
  contact: z.string().max(100).optional(),
  kind: z.enum(['direct', 'group', 'self']).optional(),
  type: z.string().max(20).optional(),
  direction: z.enum(['in', 'out']).optional(),
  from: time.optional(),
  to: time.optional(),
  cursor: z.string().regex(/^\d+:\d+$/).optional(),
  limit: int.min(1).max(200).optional(),
  order: z.enum(['asc', 'desc']).optional()
})

const counts = (db: Db) => ({ ...stats(db), lastSyncAt: Number(getState(db, 'last_sync_at')) || null })

const status = (db: Db) => {
  const alive = Date.now() - Number(getState(db, 'heartbeat') ?? 0) < 15_000
  return {
    status: alive ? getState(db, 'status') ?? 'starting' : 'worker_offline',
    detail: alive ? getState(db, 'detail') ?? '' : 'the worker process is not running',
    ...counts(db),
    sending: sendingSettings(db)
  }
}

const command = ({ db, actor }: Context, name: string) => {
  run(db, 'INSERT INTO commands (name, at) VALUES (?, ?)', name, Date.now())
  audit(db, actor, `connection.${name}`)
  return { ok: true }
}

const confirmation = z.object({ confirm: z.literal('DELETE') })

export const routes: Route[] = [
  { method: 'GET', path: '/status', scope: 'read', summary: 'Connection status and counts', handler: ({ db }) => status(db) },
  {
    method: 'GET', path: '/connection/qr', scope: 'admin', summary: 'Pairing QR as a data URL',
    handler: async ({ db }) => {
      const qr = getState(db, 'qr')
      return { status: status(db).status, qr: qr ? await QRCode.toDataURL(qr, { width: 320 }) : null }
    }
  },
  { method: 'POST', path: '/connection/reconnect', scope: 'admin', summary: 'Reconnect', handler: (c) => command(c, 'reconnect') },
  { method: 'POST', path: '/connection/logout', scope: 'admin', summary: 'Unlink from WhatsApp and delete the session', body: confirmation, handler: (c) => command(c, 'logout') },

  {
    method: 'GET', path: '/conversations', scope: 'read', summary: 'List conversations, newest first',
    query: z.object({ q: z.string().max(100).optional(), kind: z.enum(['direct', 'group', 'self']).optional(), limit: int.optional(), offset: int.min(0).optional() }),
    handler: ({ db, query }) => ({ conversations: listConversations(db, query) })
  },
  { method: 'GET', path: '/conversations/:id', scope: 'read', summary: 'One conversation', handler: (c) => getConversation(c.db, id(c)) },
  {
    method: 'PATCH', path: '/conversations/:id', scope: 'admin', summary: 'Set a display name',
    body: z.object({ alias: z.string().max(100).nullable() }),
    handler: (c) => {
      const conversation = getConversation(c.db, id(c))
      if (conversation.kind === 'group') throw new HttpError(400, 'groups keep their WhatsApp name')
      run(c.db, 'INSERT INTO contacts (id, alias) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET alias = excluded.alias', conversation.chatId, c.body.alias || null)
      return getConversation(c.db, conversation.id)
    }
  },
  {
    method: 'GET', path: '/conversations/:id/messages', scope: 'read', summary: 'Messages in a conversation, newest first',
    query: messageFilter,
    handler: (c) => {
      getConversation(c.db, id(c))
      return searchMessages(c.db, { ...c.query, conversationId: id(c) })
    }
  },

  { method: 'GET', path: '/messages', scope: 'read', summary: 'Search and filter every message', query: messageFilter, handler: ({ db, query }) => searchMessages(db, query) },
  { method: 'GET', path: '/messages/:id', scope: 'read', summary: 'One message with reactions, receipts and history', handler: (c) => getMessage(c.db, id(c)) },
  {
    method: 'GET', path: '/messages/:id/context', scope: 'read', summary: 'Messages either side',
    query: z.object({ before: int.min(0).max(100).optional(), after: int.min(0).max(100).optional() }),
    handler: (c) => getContext(c.db, id(c), c.query.before, c.query.after)
  },
  {
    method: 'GET', path: '/media/:id', scope: 'read', summary: 'Downloaded attachment for a message',
    handler: (c) => {
      const media = one<{ path: string | null }>(c.db, 'SELECT path FROM media WHERE message_id = ?', id(c))
      const root = resolvePath(c.dataDir, 'media')
      const file = media?.path ? resolvePath(root, media.path) : null
      if (!file || !file.startsWith(root + sep) || !existsSync(file)) throw new HttpError(404, 'not downloaded')
      // Always a download: never let an attachment run in the UI's origin
      c.response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment', 'x-content-type-options': 'nosniff' })
      createReadStream(file).pipe(c.response)
    }
  },

  { method: 'GET', path: '/sends', scope: 'send:draft', summary: 'Recent sends', handler: ({ db }) => ({ sends: listSends(db) }) },
  {
    method: 'POST', path: '/sends', scope: 'send:draft', summary: 'Draft a message. Nothing is sent until confirmed',
    body: z.object({ conversationId: z.number().int(), body: z.string().min(1).max(4000), idempotencyKey: z.string().min(8).max(100) }),
    handler: ({ db, body, actor }) => draftSend(db, { ...body, actor })
  },
  { method: 'GET', path: '/sends/:id', scope: 'send:draft', summary: 'Status of a send', handler: (c) => getSend(c.db, id(c)) },
  { method: 'POST', path: '/sends/:id/confirm', scope: 'send:confirm', summary: 'Confirm and send', handler: (c) => confirmSend(c.db, id(c), c.actor) },
  { method: 'POST', path: '/sends/:id/cancel', scope: 'send:draft', summary: 'Discard a draft', handler: (c) => cancelSend(c.db, id(c), c.actor) },
  {
    method: 'PUT', path: '/settings/test-mode', scope: 'admin', summary: 'Restrict sending to your own chat',
    body: z.object({ on: z.boolean() }),
    handler: ({ db, body, actor }) => {
      setTestMode(db, body.on)
      audit(db, actor, 'settings.test_mode', String(body.on))
      return sendingSettings(db)
    }
  },
  {
    method: 'PUT', path: '/conversations/:id/send-rule', scope: 'admin', summary: 'Allow or block sending to a chat',
    body: z.object({ rule: z.enum(['allow', 'block']).nullable() }),
    handler: (c) => {
      setSendRule(c.db, id(c), c.body.rule)
      audit(c.db, c.actor, `settings.send_rule.${c.body.rule}`, `conversation:${id(c)}`)
      return getConversation(c.db, id(c))
    }
  },

  {
    method: 'POST', path: '/imports', scope: 'admin', summary: 'Import a WhatsApp .txt export (body is the file)',
    query: z.object({ conversationId: int, myName: z.string().min(1).max(100), order: z.enum(['dmy', 'mdy']).optional() }),
    text: 50_000_000,
    handler: ({ db, query, body, actor }) => {
      try {
        const result = importExport(db, { ...query, text: body })
        audit(db, actor, 'import', `conversation:${query.conversationId}`)
        return result
      } catch (error) {
        throw new HttpError(400, (error as Error).message)
      }
    }
  },

  { method: 'GET', path: '/tokens', scope: 'admin', summary: 'API tokens', handler: ({ db }) => ({ tokens: listTokens(db) }) },
  {
    method: 'POST', path: '/tokens', scope: 'admin', summary: 'Create a token. Shown once',
    body: z.object({ name: z.string().min(1).max(50), scopes: z.array(z.enum(scopes)).min(1) }),
    handler: ({ db, body, actor }) => {
      audit(db, actor, 'token.create', body.name)
      return { token: createToken(db, body.name, body.scopes) }
    }
  },
  { method: 'DELETE', path: '/tokens/:id', scope: 'admin', summary: 'Revoke a token', handler: (c) => (revokeToken(c.db, id(c)), { ok: true }) },
  {
    method: 'GET', path: '/connections', scope: 'admin', summary: 'AI agents signed in over OAuth',
    handler: ({ db }) => ({ connections: all(db, 'SELECT id, client_name AS name, scopes, created_at AS createdAt, used_at AS usedAt FROM oauth_grants ORDER BY created_at DESC') })
  },
  {
    method: 'DELETE', path: '/connections/:id', scope: 'admin', summary: 'Disconnect an agent',
    handler: (c) => (run(c.db, 'DELETE FROM oauth_grants WHERE id = ?', c.params.id), audit(c.db, c.actor, 'agent.disconnect', c.params.id), { ok: true })
  },

  {
    method: 'GET', path: '/audit', scope: 'admin', summary: 'Who did what. No message text',
    handler: ({ db }) => ({ entries: all(db, 'SELECT at, actor, action, target, result FROM audit_log ORDER BY id DESC LIMIT 100') })
  },
  {
    method: 'GET', path: '/webhooks', scope: 'admin', summary: 'Outbound webhooks',
    handler: ({ db }) => ({ webhooks: all(db, 'SELECT id, url, events, include_body AS includeBody, failures, last_error AS lastError FROM webhooks ORDER BY id') })
  },
  {
    method: 'POST', path: '/webhooks', scope: 'admin', summary: 'Add a webhook. The signing secret is shown once',
    body: z.object({ url: z.url({ protocol: /^https?$/ }), events: z.array(z.string().max(40)).min(1), includeBody: z.boolean().default(false) }),
    handler: ({ db, body, actor }) => {
      const secret = createSecret()
      const { lastInsertRowid } = run(db, `INSERT INTO webhooks (url, secret, events, include_body, last_event_id)
        VALUES (?, ?, ?, ?, (SELECT coalesce(max(id), 0) FROM events))`, body.url, secret, JSON.stringify(body.events), body.includeBody ? 1 : 0)
      audit(db, actor, 'webhook.create', `webhook:${lastInsertRowid}`)
      return { id: Number(lastInsertRowid), secret }
    }
  },
  { method: 'DELETE', path: '/webhooks/:id', scope: 'admin', summary: 'Remove a webhook', handler: (c) => (run(c.db, 'DELETE FROM webhooks WHERE id = ?', id(c)), { ok: true }) },

  {
    method: 'POST', path: '/backups', scope: 'admin', summary: 'Make an encrypted backup now',
    handler: async ({ db, backupDir, backupPassphrase }) => {
      if (!backupPassphrase) throw new HttpError(400, 'set BACKUP_PASSPHRASE_FILE first')
      return { file: await backup(db, backupDir, backupPassphrase) }
    }
  },
  {
    method: 'GET', path: '/export', scope: 'admin', summary: 'Download the database, unencrypted',
    handler: ({ db, dataDir, response, actor }) => {
      const file = join(dataDir, 'db', `.export-${Date.now()}.db`)
      snapshot(db, file)
      // Login tokens and webhook secrets have no business in an export
      const contents = (() => {
        const copy = new (db.constructor as typeof import('node:sqlite').DatabaseSync)(file)
        copy.exec('DELETE FROM tokens; DELETE FROM oauth_grants; DELETE FROM oauth_codes; DELETE FROM webhooks; VACUUM')
        copy.close()
        return readFileSync(file)
      })()
      rmSync(file, { force: true })
      audit(db, actor, 'export')
      response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="messages.db"' })
      response.end(contents)
    }
  },
  {
    method: 'DELETE', path: '/archive', scope: 'admin', summary: 'Delete every stored message and contact', body: confirmation,
    handler: ({ db, dataDir, actor }) => {
      tx(db, () => db.exec('DELETE FROM outbox; DELETE FROM conversations; DELETE FROM contacts; DELETE FROM id_map; DELETE FROM events'))
      db.exec('VACUUM')
      // Empty the folders rather than remove them, they're mount points in Docker
      for (const folder of ['media', 'spool'].map((name) => join(dataDir, name)).filter((f) => existsSync(f))) {
        for (const entry of readdirSync(folder)) rmSync(join(folder, entry), { recursive: true, force: true })
      }
      audit(db, actor, 'archive.delete')
      return { ok: true }
    }
  }
]

function createSecret() {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
}

export const respond = (response: ServerResponse, result: unknown) => {
  if (result !== undefined && !response.headersSent) send(response, 200, result)
}
