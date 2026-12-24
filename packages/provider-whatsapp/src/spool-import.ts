import { existsSync, readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { BufferJSON } from 'baileys'
import { loadKey, open, type ProviderChange } from '@messages/core'
import { normalizeHistory, normalizeMessage } from './normalize.ts'

// Stage 1 kept raw events in an encrypted file. Feed them into the database once
export function importSpool(dataDir: string, keyFile: string, apply: (changes: ProviderChange[]) => void) {
  const path = join(dataDir, 'spool', 'events.jsonl.enc')
  if (!existsSync(path)) return null

  const key = loadKey(keyFile, { create: false })
  let events = 0
  let failed = 0
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line) continue
    try {
      const { event, payload } = JSON.parse(open(key, Buffer.from(line, 'base64'), 'spool'), BufferJSON.reviver)
      if (event === 'messaging-history.set') apply(normalizeHistory(payload))
      if (event === 'messages.upsert') apply(payload.messages.flatMap((message: any) => normalizeMessage(message, false)))
      events += 1
    } catch {
      failed += 1
    }
  }
  // Kept, not deleted, in case the import needs running again
  if (!failed) renameSync(path, `${path}.imported`)
  return { events, failed }
}
