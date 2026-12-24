import { createHash } from 'node:crypto'
import { all, one, run, tx, type Db } from './db.ts'
import { NotFound } from './queries.ts'

export interface ExportLine {
  sentAt: number
  sender: string
  body: string
  type: string
}

// iOS: [01/12/2026, 09:14:03] Name: text    Android: 01/12/2026, 09:14 - Name: text
const header = /^\[?(\d{1,4})[./-](\d{1,2})[./-](\d{1,4}),? (\d{1,2})[:.](\d{2})(?:[:.](\d{2}))?(?: ?([ap])\.? ?m\.?)?(?:\] | - )(.*)$/i
const placeholders: [RegExp, string][] = [
  [/<Media omitted>|<attached: [^>]+>|\(file attached\)/i, 'media'],
  [/^image omitted$/i, 'image'], [/^video omitted$/i, 'video'], [/^audio omitted$/i, 'audio'],
  [/^sticker omitted$/i, 'sticker'], [/^document omitted$|document omitted$/i, 'document'], [/^GIF omitted$/i, 'video']
]

// Times in an export are local wall-clock time, so run this with TZ set to where it was exported
export function parseExport(text: string, order?: 'dmy' | 'mdy'): ExportLine[] {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/).map((l) => l.replace(/[‎‏]/g, '').replace(/[  ]/g, ' '))
  const heads = lines.map((line) => header.exec(line))
  // UK order unless some date can only be US
  order ??= heads.some((m) => m && m[1].length < 4 && Number(m[2]) > 12) ? 'mdy' : 'dmy'

  const entries: { at: number, rest: string }[] = []
  lines.forEach((line, i) => {
    const m = heads[i]
    if (!m) {
      const last = entries.at(-1)
      if (last) last.rest += `\n${line}`
      return
    }
    const [, a, b, c, hour, minute, second = '0', meridiem, rest] = m
    const [year, month, day] = a.length === 4 ? [a, b, c] : order === 'mdy' ? [c, a, b] : [c, b, a]
    let h = Number(hour)
    if (meridiem) h = (h % 12) + (meridiem.toLowerCase() === 'p' ? 12 : 0)
    const at = new Date(Number(year.length === 2 ? `20${year}` : year), Number(month) - 1, Number(day), h, Number(minute), Number(second))
    entries.push({ at: at.getTime(), rest })
  })

  return entries.flatMap(({ at, rest }) => {
    const split = rest.indexOf(': ')
    // No "Name: " means a system line (encryption notice, group changes)
    if (split === -1) return []
    const sender = rest.slice(0, split)
    const body = rest.slice(split + 2).replace(/\s*<This message was edited>$/i, '').trimEnd()
    if (/Messages and calls are end-to-end encrypted/i.test(body)) return []
    const type = placeholders.find(([pattern]) => pattern.test(body))?.[1] ?? 'text'
    return [{ sentAt: at, sender, body, type }]
  })
}

export interface ImportOptions {
  conversationId: number
  text: string
  myName: string // how you appear in the export
  order?: 'dmy' | 'mdy'
}

export function importExport(db: Db, { conversationId, text, myName, order }: ImportOptions) {
  if (!one(db, 'SELECT 1 FROM conversations WHERE id = ?', conversationId)) throw new NotFound('conversation not found')
  const lines = parseExport(text, order)
  const senders = [...new Set(lines.map((l) => l.sender))]
  if (lines.length && !senders.includes(myName)) {
    throw new Error(`"${myName}" doesn't appear in this export. Senders: ${senders.join(', ')}`)
  }

  return tx(db, () => {
    const claimed = new Set<number>()
    const seen = new Map<string, number>()
    let inserted = 0
    let duplicates = 0

    for (const line of lines) {
      const direction = line.sender === myName ? 'out' : 'in'
      const fingerprint = `${line.sentAt}|${line.sender}|${line.body}`
      const occurrence = seen.get(fingerprint) ?? 0
      seen.set(fingerprint, occurrence + 1)
      const id = `import:${createHash('sha256').update(`${fingerprint}|${occurrence}`).digest('hex').slice(0, 32)}`

      // Exports only have minute precision, so allow some slack. Each stored row matches once
      const match = all<{ id: number }>(db, `SELECT id FROM messages WHERE conversation_id = ? AND (provider_msg_id = ?
        OR (source != 'import' AND direction = ? AND (body = ? OR (? != 'text' AND type != 'text'))
        AND sent_at BETWEEN ? AND ?)) ORDER BY abs(sent_at - ?)`,
        conversationId, id, direction, line.body, line.type, line.sentAt - 90_000, line.sentAt + 90_000, line.sentAt)
        .find((row) => !claimed.has(row.id))
      if (match) {
        claimed.add(match.id)
        duplicates += 1
        continue
      }

      const { lastInsertRowid } = run(db, `INSERT INTO messages (conversation_id, provider_msg_id, sender_name, direction,
        type, body, sent_at, source) VALUES (?, ?, ?, ?, ?, ?, ?, 'import')`,
        conversationId, id, line.sender, direction, line.type, line.body, line.sentAt)
      claimed.add(Number(lastInsertRowid))
      inserted += 1
    }

    run(db, 'UPDATE conversations SET last_message_at = (SELECT max(sent_at) FROM messages WHERE conversation_id = ?1) WHERE id = ?1', conversationId)
    return { total: lines.length, inserted, duplicates }
  })
}
