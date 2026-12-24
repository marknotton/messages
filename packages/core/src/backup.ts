import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto'
import { closeSync, createReadStream, createWriteStream, existsSync, mkdirSync, openSync, readdirSync, readSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { run, type Db } from './db.ts'

// File layout: "MSGB1" | salt (16) | iv (12) | ciphertext | tag (16)
const MAGIC = Buffer.from('MSGB1')

export function snapshot(db: Db, path: string) {
  rmSync(path, { force: true })
  run(db, 'VACUUM INTO ?', path)
}

export async function backup(db: Db, directory: string, passphrase: string, keep = 14) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const plain = join(directory, `.snapshot-${process.pid}.db`)
  const target = join(directory, `messages-${new Date().toISOString().replace(/[:.]/g, '-')}.db.enc`)
  snapshot(db, plain)
  try {
    const salt = randomBytes(16)
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', scryptSync(passphrase, salt, 32), iv)
    const out = createWriteStream(target, { mode: 0o600 })
    out.write(Buffer.concat([MAGIC, salt, iv]))
    await pipeline(createReadStream(plain), cipher, out, { end: false })
    await new Promise<void>((resolve) => out.end(cipher.getAuthTag(), resolve))
  } finally {
    rmSync(plain, { force: true })
  }
  const old = readdirSync(directory).filter((f) => f.endsWith('.db.enc')).sort().slice(0, -keep)
  for (const file of old) rmSync(join(directory, file))
  return target
}

export async function restore(source: string, target: string, passphrase: string) {
  if (existsSync(target)) throw new Error(`${target} already exists, move it away first`)
  const size = statSync(source).size
  const header = Buffer.alloc(33)
  const tag = Buffer.alloc(16)
  const fd = openSync(source, 'r')
  readSync(fd, header, 0, 33, 0)
  readSync(fd, tag, 0, 16, size - 16)
  closeSync(fd)
  if (!header.subarray(0, 5).equals(MAGIC)) throw new Error('not a messages backup')

  const decipher = createDecipheriv('aes-256-gcm', scryptSync(passphrase, header.subarray(5, 21), 32), header.subarray(21))
  decipher.setAuthTag(tag)
  try {
    await pipeline(createReadStream(source, { start: 33, end: size - 17 }), decipher, createWriteStream(target, { mode: 0o600 }))
  } catch {
    rmSync(target, { force: true })
    throw new Error('wrong passphrase or damaged backup')
  }
}
