import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  cancelSend, confirmSend, createArchive, draftSend, getContext, getMessage, getSend, importExport, listConversations,
  openDb, parseExport, searchMessages, setSendRule, setTestMode, type MessageData
} from './index.ts'

const ME = '440000000000@s.whatsapp.net'
const SAM = '441111111111@s.whatsapp.net'
const SAM_LID = '9999@lid'
const T = new Date(2026, 11, 1, 9, 14).getTime()

const msg = (over: Partial<MessageData> = {}): MessageData => ({
  id: 'A', chatId: SAM, senderId: SAM, fromMe: false, type: 'text', body: 'see you at the school meeting', sentAt: T, ...over
})

const setup = () => {
  const db = openDb(':memory:')
  const archive = createArchive(db)
  archive.setSelf([ME])
  return { db, archive }
}

const chat = (db: ReturnType<typeof openDb>, kind: string) => (listConversations(db, { kind })[0] as any).id as number

test('re-syncing the same message is a no-op', () => {
  const { db, archive } = setup()
  for (let i = 0; i < 2; i++) archive.apply([{ kind: 'message', message: msg(), live: false }])
  assert.equal(searchMessages(db, {}).messages.length, 1)
})

test('LID and phone number chats merge into one', () => {
  const { db, archive } = setup()
  archive.apply([
    { kind: 'message', message: msg({ id: 'L', chatId: SAM_LID, senderId: SAM_LID }), live: false },
    { kind: 'message', message: msg({ id: 'P', sentAt: T + 1000 }), live: false },
    { kind: 'contact', contact: { id: SAM, altId: SAM_LID, savedName: 'Sam' } }
  ])
  const chats = listConversations(db, { kind: 'direct' }) as any[]
  assert.equal(chats.length, 1)
  assert.equal(chats[0].messageCount, 2)
  assert.equal(chats[0].name, 'Sam')
  // and later traffic on either id lands in the same place
  archive.apply([{ kind: 'message', message: msg({ id: 'L2', chatId: SAM_LID, senderId: SAM_LID }), live: true }])
  assert.equal((listConversations(db, { kind: 'direct' }) as any[])[0].messageCount, 3)
})

test('search, filters, context and pagination', () => {
  const { db, archive } = setup()
  archive.apply([0, 1, 2, 3, 4].map((i) => ({ kind: 'message' as const, live: false, message: msg({ id: `m${i}`, sentAt: T + i, body: `number ${i}` }) })))
  assert.equal(searchMessages(db, { q: 'numb 3' }).messages[0].body, 'number 3')
  assert.equal(searchMessages(db, { q: 'number "3', phrase: true }).messages.length, 1)
  assert.equal(searchMessages(db, { q: 'AND OR (' }).messages.length, 0)
  assert.equal(searchMessages(db, { contact: '4411' }).messages.length, 5)
  const first = searchMessages(db, { limit: 2 })
  assert.deepEqual(searchMessages(db, { limit: 2, cursor: first.nextCursor! }).messages.map((m) => m.body), ['number 2', 'number 1'])
  const middle = searchMessages(db, { q: '2' }).messages[0].id
  assert.deepEqual(getContext(db, middle, 1, 1).messages.map((m) => m.body), ['number 1', 'number 2', 'number 3'])
})

test('edits keep history, deletes keep text, status only moves forward', () => {
  const { db, archive } = setup()
  archive.apply([
    { kind: 'message', message: msg({ fromMe: true, senderId: null, status: 'sent' }), live: true },
    { kind: 'receipt', chatId: SAM, id: 'A', status: 'read', at: T },
    { kind: 'receipt', chatId: SAM, id: 'A', status: 'delivered', at: T },
    { kind: 'edit', chatId: SAM, id: 'A', body: 'changed', at: T },
    { kind: 'delete', chatId: SAM, id: 'A', at: T }
  ])
  const row = getMessage(db, searchMessages(db, {}).messages[0].id)
  assert.equal(row.status, 'read')
  assert.equal(row.body, 'changed')
  assert.equal(row.revisions.length, 1)
  assert.ok(row.deletedAt)
  assert.equal(searchMessages(db, { q: 'changed' }).messages.length, 1)
})

test('export parser handles both formats, multi-line and system lines', () => {
  const lines = parseExport([
    '01/12/2026, 09:13 - Messages and calls are end-to-end encrypted. Tap to learn more.',
    '01/12/2026, 09:14 - Sam: first line',
    'second line',
    '[13/12/2026, 9:15:02 pm] Me: <Media omitted>'
  ].join('\n'))
  assert.equal(lines.length, 2)
  assert.equal(lines[0].body, 'first line\nsecond line')
  assert.equal(new Date(lines[1].sentAt).getHours(), 21)
  assert.equal(lines[1].type, 'media')
})

test('importing never duplicates, in either order', () => {
  const { db, archive } = setup()
  archive.apply([{ kind: 'message', message: msg({ sentAt: T + 30_000 }), live: false }])
  const conversationId = chat(db, 'direct')
  const text = '01/12/2026, 09:13 - Sam: older\n01/12/2026, 09:14 - Sam: see you at the school meeting\n01/12/2026, 09:15 - Me: ok\n01/12/2026, 09:15 - Me: ok'
  assert.deepEqual(importExport(db, { conversationId, text, myName: 'Me' }), { total: 4, inserted: 3, duplicates: 1 })
  assert.deepEqual(importExport(db, { conversationId, text, myName: 'Me' }), { total: 4, inserted: 0, duplicates: 4 })
  // the real message arriving after the import upgrades the imported row
  archive.apply([{ kind: 'message', message: msg({ id: 'OLD', body: 'older', sentAt: T - 45_000 }), live: false }])
  assert.equal(searchMessages(db, {}).messages.length, 4)
  assert.throws(() => importExport(db, { conversationId, text, myName: 'Nobody' }), /Senders/)
})

test('sending is off, then test-mode, then allowlisted, and never twice', () => {
  const { db, archive } = setup()
  archive.apply([{ kind: 'message', message: msg(), live: false }])
  const self = chat(db, 'self')
  const sam = chat(db, 'direct')
  const draft = (conversationId: number, key: string) => draftSend(db, { conversationId, body: 'hi', idempotencyKey: key, actor: 'test' })

  delete process.env.SENDING_ENABLED
  assert.throws(() => draft(self, 'a'), /disabled/)
  process.env.SENDING_ENABLED = 'true'
  assert.throws(() => draft(sam, 'b'), /test mode/)

  const send = draft(self, 'c')
  assert.equal(send.state, 'awaiting_confirmation')
  assert.equal(draft(self, 'c').id, send.id)
  assert.equal(confirmSend(db, send.id, 'test').state, 'approved')
  assert.equal(confirmSend(db, send.id, 'test').state, 'approved')
  assert.equal(getSend(db, send.id).deliveryStatus, 'accepted')
  assert.throws(() => cancelSend(db, send.id, 'test'))

  setTestMode(db, false)
  assert.throws(() => draft(sam, 'd'), /allowlist/)
  setSendRule(db, sam, 'allow')
  const allowed = draft(sam, 'e')
  setSendRule(db, sam, 'block')
  assert.throws(() => confirmSend(db, allowed.id, 'test'), /blocked/)
  delete process.env.SENDING_ENABLED
})
