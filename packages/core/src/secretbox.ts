import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

// AES-256-GCM, output layout: iv (12) | tag (16) | ciphertext
export function seal(key: Buffer, plain: string, context: string): Buffer {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv).setAAD(Buffer.from(context))
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), body])
}

export function open(key: Buffer, sealed: Uint8Array, context: string): string {
  const buf = Buffer.from(sealed)
  const decipher = createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12))
    .setAAD(Buffer.from(context))
    .setAuthTag(buf.subarray(12, 28))
  return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8')
}

export function loadKey(path: string, { create }: { create: boolean }): Buffer {
  if (!existsSync(path)) {
    if (!create) throw new Error(`Encryption key missing: ${path}. Restore it, or reset the session and re-pair.`)
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileSync(path, randomBytes(32).toString('base64'), { mode: 0o600, flag: 'wx' })
  }
  try {
    chmodSync(path, 0o600)
  } catch {
    // Read-only mount or owned by someone else, the host's permissions apply
  }
  const key = Buffer.from(readFileSync(path, 'utf8').trim(), 'base64')
  if (key.length !== 32) throw new Error(`Encryption key at ${path} is not 32 bytes of base64`)
  return key
}
