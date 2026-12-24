import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openAuthStore } from './auth-store.ts'

test('creds and keys survive a restart and are not stored in plain text', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'auth-'))
  const path = join(dir, 'auth.db')
  const key = randomBytes(32)

  const first = openAuthStore(path, key)
  first.state.creds.me = { id: '440000000000:1@s.whatsapp.net' }
  first.saveCreds()
  await first.state.keys.set({ session: { a: Buffer.from('signal-session') } })
  const noise = Buffer.from(first.state.creds.noiseKey.private)
  first.close()

  const second = openAuthStore(path, key)
  assert.equal(second.state.creds.me?.id, '440000000000:1@s.whatsapp.net')
  assert.deepEqual(Buffer.from(second.state.creds.noiseKey.private), noise)
  const { a } = await second.state.keys.get('session', ['a', 'missing'])
  assert.equal(Buffer.from(a).toString(), 'signal-session')

  await second.state.keys.set({ session: { a: null } })
  assert.deepEqual(await second.state.keys.get('session', ['a']), {})

  for (const file of readdirSync(dir)) {
    assert.ok(!readFileSync(join(dir, file)).includes('440000000000'))
  }
  second.close()
})
