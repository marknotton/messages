import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { backup, createArchive, createToken, openDb, restore, searchMessages } from '@messages/core'
import { createApi } from './server.ts'

const listen = async (server: ReturnType<typeof createServer>) => {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

test('auth, scopes, search, sending, webhooks and backups', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'api-'))
  const db = openDb(join(dir, 'db', 'messages.db'))
  const archive = createArchive(db)
  archive.setSelf(['440000000000@s.whatsapp.net'])
  const { server, dispatcher } = createApi({ db, dataDir: dir, webDir: join(dir, 'web'), backupDir: join(dir, 'backups'), password: 'correct-horse-battery' })
  const base = await listen(server)
  t.after(() => server.close())

  const received: { body: string, signature: string, timestamp: string }[] = []
  const hook = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => (body += chunk))
    request.on('end', () => {
      received.push({ body, signature: String(request.headers['x-messages-signature']), timestamp: String(request.headers['x-messages-timestamp']) })
      response.end()
    })
  })
  const hookUrl = await listen(hook)
  t.after(() => hook.close())

  const call = async (path: string, token?: string, init: RequestInit = {}) => {
    const response = await fetch(`${base}/api/v1${path}`, { ...init, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...init.headers } })
    return { status: response.status, body: await response.json() as any, headers: response.headers }
  }
  const post = (body: unknown) => ({ method: 'POST', body: JSON.stringify(body) })

  assert.equal((await call('/status')).status, 401)
  assert.equal((await call('/login', undefined, post({ password: 'nope' }))).status, 401)
  const login = await call('/login', undefined, post({ password: 'correct-horse-battery' }))
  const cookie = login.headers.get('set-cookie')!.split(';')[0]
  assert.equal((await call('/status', undefined, { headers: { cookie } })).status, 200)
  assert.equal((await call('/status', undefined, { headers: { cookie, origin: 'https://evil.example' } })).status, 401)

  const read = createToken(db, 'ai', ['read'])
  const drafter = createToken(db, 'drafter', ['read', 'send:draft'])
  const admin = createToken(db, 'me', ['admin'])

  const added = await call('/webhooks', admin, post({ url: hookUrl, events: ['message.received'], includeBody: true }))
  archive.apply([{ kind: 'message', live: true, message: { id: 'a', chatId: '441111111111@s.whatsapp.net', senderId: '441111111111@s.whatsapp.net', senderName: 'Sam', fromMe: false, type: 'text', body: 'when are you home', sentAt: Date.now() } }])
  await dispatcher.tick()
  assert.equal(received.length, 1)
  assert.equal(JSON.parse(received[0].body).data.body, 'when are you home')
  assert.equal(received[0].signature, `sha256=${createHmac('sha256', added.body.secret).update(`${received[0].timestamp}.${received[0].body}`).digest('hex')}`)

  assert.equal((await call('/messages?q=home', read)).body.messages.length, 1)
  assert.equal((await call('/messages?from=garbage', read)).status, 400)
  assert.equal((await call('/messages/999', read)).status, 404)
  assert.equal((await call('/tokens', read)).status, 403)

  process.env.SENDING_ENABLED = 'true'
  t.after(() => delete process.env.SENDING_ENABLED)
  const self = (await call('/conversations?kind=self', read)).body.conversations[0].id
  const draft = { conversationId: self, body: 'test', idempotencyKey: 'key-12345' }
  assert.equal((await call('/sends', read, post(draft))).status, 403)
  const send = await call('/sends', drafter, post(draft))
  assert.equal(send.body.state, 'awaiting_confirmation')
  assert.equal((await call(`/sends/${send.body.id}/confirm`, drafter, { method: 'POST' })).status, 403)
  assert.equal((await call(`/sends/${send.body.id}/confirm`, admin, { method: 'POST' })).body.state, 'approved')
  assert.ok((await call('/openapi.json', read)).body.paths['/api/v1/sends'])

  const exported = await fetch(`${base}/api/v1/export`, { headers: { authorization: `Bearer ${admin}` } })
  assert.equal(exported.status, 200)
  assert.ok((await exported.arrayBuffer()).byteLength > 1000)

  const file = await backup(db, join(dir, 'backups'), 'passphrase')
  await assert.rejects(restore(file, join(dir, 'wrong.db'), 'not it'), /wrong passphrase/)
  await restore(file, join(dir, 'restored.db'), 'passphrase')
  assert.equal(searchMessages(openDb(join(dir, 'restored.db')), { q: 'home' }).messages.length, 1)
})
