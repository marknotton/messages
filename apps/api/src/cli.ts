import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { backup, openDb, restore } from '@messages/core'

const root = resolve(import.meta.dirname, '../../..')
const dataDir = process.env.DATA_DIR ?? join(root, 'data')
const [command, file] = process.argv.slice(2)
const passphraseFile = process.env.BACKUP_PASSPHRASE_FILE ?? join(root, 'secrets', 'backup_passphrase')
const passphrase = readFileSync(passphraseFile, 'utf8').trim()

if (command === 'backup') {
  console.log(await backup(openDb(join(dataDir, 'db', 'messages.db')), process.env.BACKUP_DIR ?? join(root, 'backups'), passphrase))
} else if (command === 'restore' && file) {
  await restore(file, join(dataDir, 'db', 'messages.db'), passphrase)
  console.log('restored')
} else {
  console.log('usage: cli.ts backup | restore <file>')
  process.exit(1)
}
