import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { BufferJSON, initAuthCreds, proto, type AuthenticationState, type SignalDataTypeMap } from 'baileys'
import { open, seal } from '@messages/core'

// Baileys ships a SQLite store but it writes keys in plain text, hence this one
export function openAuthStore(path: string, key: Buffer) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(path)
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS auth (
      type TEXT NOT NULL, id TEXT NOT NULL, value BLOB NOT NULL,
      PRIMARY KEY (type, id)
    );
  `)

  const select = db.prepare('SELECT value FROM auth WHERE type = ? AND id = ?')
  const upsert = db.prepare('INSERT INTO auth (type, id, value) VALUES (?, ?, ?) ON CONFLICT (type, id) DO UPDATE SET value = excluded.value')
  const remove = db.prepare('DELETE FROM auth WHERE type = ? AND id = ?')

  const read = (type: string, id: string): any => {
    const row = select.get(type, id) as { value: Uint8Array } | undefined
    if (!row) return undefined
    return JSON.parse(open(key, row.value, `${type}:${id}`), BufferJSON.reviver)
  }

  const write = (type: string, id: string, value: unknown) => {
    upsert.run(type, id, seal(key, JSON.stringify(value, BufferJSON.replacer), `${type}:${id}`))
  }

  const state: AuthenticationState = {
    creds: read('creds', 'me') ?? initAuthCreds(),
    keys: {
      get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
        const found: { [id: string]: SignalDataTypeMap[T] } = {}
        for (const id of ids) {
          let value = read(type, id)
          if (value === undefined) continue
          if (type === 'app-state-sync-key') value = proto.Message.AppStateSyncKeyData.fromObject(value)
          found[id] = value
        }
        return found
      },
      set: async (data) => {
        db.exec('BEGIN IMMEDIATE')
        try {
          for (const [type, entries] of Object.entries(data)) {
            for (const [id, value] of Object.entries(entries ?? {})) {
              if (value === null || value === undefined) remove.run(type, id)
              else write(type, id, value)
            }
          }
          db.exec('COMMIT')
        } catch (error) {
          db.exec('ROLLBACK')
          throw error
        }
      }
    }
  }

  return {
    state,
    saveCreds: () => write('creds', 'me', state.creds),
    wipe: () => db.exec('DELETE FROM auth'),
    close: () => db.close()
  }
}
