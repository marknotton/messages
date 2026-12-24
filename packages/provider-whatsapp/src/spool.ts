import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { BufferJSON } from 'baileys'
import { seal } from '@messages/core'

// WhatsApp only sends history once per pairing. Stage 1 has no message database,
// so keep the raw events (encrypted, one per line) for stage 2 to import.
export function createSpool(path: string, key: Buffer) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  return (event: string, payload: unknown) => {
    const json = JSON.stringify({ event, at: Date.now(), payload }, BufferJSON.replacer)
    appendFileSync(path, seal(key, json, 'spool').toString('base64') + '\n', { mode: 0o600 })
  }
}
