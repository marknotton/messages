import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { loadKey, onClose, open, seal } from './index.ts'

test('fatal codes stop instead of looping', () => {
  for (const code of [401, 403, 411, 440]) {
    assert.equal(onClose({ code, paired: true, attempt: 0 }).action, 'stop')
  }
})

test('restart after pairing is immediate', () => {
  assert.deepEqual(onClose({ code: 515, paired: true, attempt: 4 }), { action: 'reconnect', delayMs: 0 })
})

test('network drops back off and cap at 5 minutes', () => {
  const delay = (attempt: number) => {
    const result = onClose({ code: 408, paired: true, attempt }, () => 1)
    assert.equal(result.action, 'reconnect')
    return result.action === 'reconnect' ? result.delayMs : -1
  }
  assert.equal(delay(0), 2000)
  assert.equal(delay(3), 16000)
  assert.equal(delay(30), 300000)
})

test('an unscanned QR gives up', () => {
  assert.equal(onClose({ code: 408, paired: false, attempt: 3 }).action, 'stop')
})

test('sealed values round trip and are bound to their context', () => {
  const key = randomBytes(32)
  const sealed = seal(key, 'secret', 'session:1')
  assert.equal(open(key, sealed, 'session:1'), 'secret')
  assert.ok(!sealed.includes('secret'))
  assert.throws(() => open(key, sealed, 'session:2'))
  assert.throws(() => open(randomBytes(32), sealed, 'session:1'))
})

test('key file is created once, private, and reused', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'key-')), 'auth_key')
  assert.throws(() => loadKey(path, { create: false }))
  const first = loadKey(path, { create: true })
  assert.deepEqual(loadKey(path, { create: true }), first)
  assert.equal(statSync(path).mode & 0o777, 0o600)
})
