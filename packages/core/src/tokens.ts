import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { all, one, run, type Db } from './db.ts'

export const scopes = ['read', 'send:draft', 'send:confirm', 'events', 'admin'] as const
export type Scope = (typeof scopes)[number]

export const hashSecret = (value: string) => createHash('sha256').update(value).digest('hex')
export const newSecret = (prefix: string) => `${prefix}_${randomBytes(32).toString('base64url')}`
export const safeEqual = (a: string, b: string) => timingSafeEqual(Buffer.from(hashSecret(a)), Buffer.from(hashSecret(b)))

export function createToken(db: Db, name: string, granted: Scope[], options: { expiresAt?: number, grantId?: string } = {}) {
  const token = newSecret('msg')
  run(db, 'INSERT INTO tokens (name, hash, scopes, created_at, expires_at, grant_id) VALUES (?, ?, ?, ?, ?, ?)',
    name, hashSecret(token), granted.join(' '), Date.now(), options.expiresAt ?? null, options.grantId ?? null)
  return token
}

export function verifyToken(db: Db, token: string) {
  const row = one<{ id: number, name: string, scopes: string, expires_at: number | null }>(db,
    'SELECT id, name, scopes, expires_at FROM tokens WHERE hash = ?', hashSecret(token))
  if (!row || (row.expires_at && row.expires_at < Date.now())) return null
  run(db, 'UPDATE tokens SET last_used_at = ? WHERE id = ?', Date.now(), row.id)
  return { id: row.id, name: row.name, scopes: row.scopes.split(' ') as Scope[] }
}

export const hasScope = (granted: Scope[], needed: Scope) => granted.includes(needed) || granted.includes('admin')

// Manual tokens only. Sign-ins and agent grants are listed separately
export const listTokens = (db: Db) => all(db,
  `SELECT id, name, scopes, created_at AS createdAt, last_used_at AS lastUsedAt FROM tokens
   WHERE grant_id IS NULL AND expires_at IS NULL ORDER BY id`)

export const revokeToken = (db: Db, id: number) => run(db, 'DELETE FROM tokens WHERE id = ?', id)

export function loadPassword(path: string) {
  if (process.env.ADMIN_PASSWORD) return process.env.ADMIN_PASSWORD
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileSync(path, randomBytes(18).toString('base64url') + '\n', { mode: 0o600, flag: 'wx' })
  }
  try {
    chmodSync(path, 0o600)
  } catch {
    // Read-only mount or owned by someone else, the host's permissions apply
  }
  const password = readFileSync(path, 'utf8').trim()
  if (password.length < 12) throw new Error('admin password must be at least 12 characters')
  return password
}
