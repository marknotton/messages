import assert from 'node:assert/strict'
import { test } from 'node:test'
import { WAMessageStubType } from 'baileys'
import { createArchive, getMessage, openDb, searchMessages } from '@messages/core'
import { normalizeHistory, normalizeMessage, normalizeUpdates } from './normalize.ts'

const jid = '441111111111@s.whatsapp.net'
const key = (id: string, fromMe = false) => ({ id, remoteJid: jid, fromMe })

test('history, reactions, edits and deletes reach the archive', () => {
  const db = openDb(':memory:')
  const archive = createArchive(db)
  archive.apply(normalizeHistory({
    chats: [{ id: jid, name: 'Sam' } as any],
    contacts: [{ id: '9999@lid', phoneNumber: jid, notify: 'Sammy' } as any],
    messages: [
      { key: key('a'), messageTimestamp: 1000, message: { conversation: 'hello' } },
      { key: key('b'), messageTimestamp: 1001, message: { imageMessage: { caption: 'photo', mimetype: 'image/jpeg' } } },
      { key: key('c'), messageTimestamp: 1002, message: { reactionMessage: { key: key('a'), text: '👍' } } },
      { key: { id: 'd', remoteJid: 'status@broadcast' }, messageTimestamp: 1003, message: { conversation: 'status' } }
    ] as any
  }))

  const rows = searchMessages(db, { order: 'asc' }).messages
  assert.deepEqual(rows.map((r) => [r.type, r.body, r.conversation]), [['text', 'hello', 'Sam'], ['image', 'photo', 'Sam']])
  assert.equal(getMessage(db, rows[0].id).reactions.length, 1)

  archive.apply(normalizeUpdates([
    { key: key('a'), update: { message: { editedMessage: { message: { conversation: 'hello there' } } } } } as any,
    { key: key('b'), update: { message: null, messageStubType: WAMessageStubType.REVOKE } } as any
  ]))
  assert.equal(getMessage(db, rows[0].id).body, 'hello there')
  assert.ok(getMessage(db, rows[1].id).deletedAt)
  assert.deepEqual(normalizeMessage({ key: key('e') } as any, true), [])
})
