import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createArchive, loadKey, openDb, searchMessages, seal } from '@messages/core'
import { importSpool } from './spool-import.ts'

test('the stage 1 spool imports once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'spool-'))
  const keyFile = join(dir, 'key')
  const key = loadKey(keyFile, { create: true })
  mkdirSync(join(dir, 'spool'))
  const event = {
    event: 'messaging-history.set',
    payload: { chats: [], contacts: [], messages: [{ key: { id: 'a', remoteJid: '9999@lid' }, messageTimestamp: 1, message: { conversation: 'hi' } }] }
  }
  appendFileSync(join(dir, 'spool', 'events.jsonl.enc'), seal(key, JSON.stringify(event), 'spool').toString('base64') + '\n')

  const db = openDb(':memory:')
  const archive = createArchive(db)
  assert.deepEqual(importSpool(dir, keyFile, archive.apply), { events: 1, failed: 0 })
  assert.equal(importSpool(dir, keyFile, archive.apply), null)
  assert.deepEqual(archive.unlinkedLids(), ['9999@lid'])
  archive.link('9999@lid', '441111111111@s.whatsapp.net')
  assert.equal(searchMessages(db, { contact: '4411' }).messages.length, 1)
})
