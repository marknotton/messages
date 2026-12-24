import { all, one, type Db } from './db.ts'

export class NotFound extends Error {}

const nameOf = (contact: string) => `coalesce(${contact}.alias, ${contact}.saved_name, ${contact}.push_name, ${contact}.phone)`

const conversationSelect = `
  SELECT c.id, c.provider, c.kind,
    coalesce(CASE c.kind WHEN 'self' THEN 'Message yourself' END, c.title, ${nameOf('p')}, c.chat_id) AS name,
    p.phone, c.chat_id AS chatId, c.last_message_at AS lastMessageAt,
    (SELECT count(*) FROM messages m WHERE m.conversation_id = c.id) AS messageCount,
    (SELECT substr(coalesce(m.body, '[' || m.type || ']'), 1, 120) FROM messages m
      WHERE m.conversation_id = c.id AND m.deleted_at IS NULL ORDER BY m.sent_at DESC, m.id DESC LIMIT 1) AS preview,
    (SELECT rule FROM send_rules r WHERE r.conversation_id = c.id) AS sendRule
  FROM conversations c LEFT JOIN contacts p ON p.id = c.chat_id`

const messageSelect = `
  SELECT m.id, m.conversation_id AS conversationId, m.provider_msg_id AS providerMessageId,
    coalesce(CASE c.kind WHEN 'self' THEN 'Message yourself' END, c.title, ${nameOf('p')}, c.chat_id) AS conversation,
    CASE m.direction WHEN 'out' THEN 'me' ELSE coalesce(${nameOf('s')}, m.sender_name, ${nameOf('p')}, m.sender_id, c.chat_id) END AS sender,
    m.direction, m.type, m.body, m.sent_at AS sentAt, m.status, m.quoted_msg_id AS quotedId,
    m.edited_at AS editedAt, m.deleted_at AS deletedAt, m.source
  FROM messages m
  JOIN conversations c ON c.id = m.conversation_id
  LEFT JOIN contacts p ON p.id = c.chat_id
  LEFT JOIN contacts s ON s.id = m.sender_id`

const clamp = (limit: number | undefined, fallback = 50) => Math.min(Math.max(Math.trunc(limit ?? fallback) || fallback, 1), 200)
const like = (text: string) => `%${text.replace(/[\\%_]/g, '\\$&')}%`

export interface ConversationFilter { q?: string, kind?: string, limit?: number, offset?: number }

export function listConversations(db: Db, { q, kind, limit, offset = 0 }: ConversationFilter = {}) {
  const where: string[] = []
  const params: unknown[] = []
  if (q) {
    where.push(`(c.title LIKE ? ESCAPE '\\' OR p.alias LIKE ? ESCAPE '\\' OR p.saved_name LIKE ? ESCAPE '\\'
      OR p.push_name LIKE ? ESCAPE '\\' OR p.phone LIKE ? ESCAPE '\\')`)
    params.push(...Array(5).fill(like(q)))
  }
  if (kind) {
    where.push('c.kind = ?')
    params.push(kind)
  }
  return all(db, `${conversationSelect} ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY c.last_message_at DESC NULLS LAST, c.id LIMIT ? OFFSET ?`, ...params, clamp(limit), offset)
}

export function getConversation(db: Db, id: number) {
  const row = one<any>(db, `${conversationSelect} WHERE c.id = ?`, id)
  if (!row) throw new NotFound('conversation not found')
  return row
}

export interface SearchFilter {
  q?: string
  phrase?: boolean
  conversationId?: number
  contact?: string // name or phone, matches the chat or the sender
  kind?: string
  type?: string
  direction?: string
  from?: number
  to?: number
  cursor?: string // "sentAt:id" of the last row seen
  limit?: number
  order?: 'asc' | 'desc'
}

// Quotes every word so user input can't use (or break on) FTS operators
export function ftsQuery(text: string, phrase = false) {
  const quote = (value: string) => `"${value.replaceAll('"', '""')}"`
  if (phrase) return quote(text)
  return text.split(/\s+/).filter(Boolean).map((word) => `${quote(word)}*`).join(' ')
}

export function searchMessages(db: Db, filter: SearchFilter) {
  const where: string[] = []
  const params: unknown[] = []
  const add = (sql: string, ...values: unknown[]) => {
    where.push(sql)
    params.push(...values)
  }

  if (filter.q?.trim()) add('m.id IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?)', ftsQuery(filter.q, filter.phrase))
  if (filter.conversationId) add('m.conversation_id = ?', filter.conversationId)
  if (filter.contact) {
    const value = like(filter.contact)
    add(`(c.title LIKE ? ESCAPE '\\' OR p.alias LIKE ? ESCAPE '\\' OR p.saved_name LIKE ? ESCAPE '\\' OR p.push_name LIKE ? ESCAPE '\\'
      OR p.phone LIKE ? ESCAPE '\\' OR s.alias LIKE ? ESCAPE '\\' OR s.saved_name LIKE ? ESCAPE '\\' OR s.push_name LIKE ? ESCAPE '\\'
      OR s.phone LIKE ? ESCAPE '\\')`, ...Array(9).fill(value))
  }
  if (filter.kind) add('c.kind = ?', filter.kind)
  if (filter.type) add('m.type = ?', filter.type)
  if (filter.direction) add('m.direction = ?', filter.direction)
  if (filter.from !== undefined) add('m.sent_at >= ?', filter.from)
  if (filter.to !== undefined) add('m.sent_at <= ?', filter.to)

  const order = filter.order === 'asc' ? 'ASC' : 'DESC'
  if (filter.cursor) {
    const [at, id] = filter.cursor.split(':').map(Number)
    add(`(m.sent_at, m.id) ${order === 'ASC' ? '>' : '<'} (?, ?)`, at, id)
  }

  const limit = clamp(filter.limit)
  const rows = all<any>(db, `${messageSelect} ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY m.sent_at ${order}, m.id ${order} LIMIT ?`, ...params, limit)
  const last = rows.at(-1)
  return { messages: rows, nextCursor: rows.length === limit ? `${last.sentAt}:${last.id}` : null }
}

export function getMessage(db: Db, id: number) {
  const row = one<any>(db, `${messageSelect} WHERE m.id = ?`, id)
  if (!row) throw new NotFound('message not found')
  return {
    ...row,
    reactions: all(db, `SELECT coalesce(${nameOf('p')}, r.sender_id) AS sender, r.emoji FROM reactions r
      LEFT JOIN contacts p ON p.id = r.sender_id WHERE r.message_id = ?`, id),
    receipts: all(db, `SELECT coalesce(${nameOf('p')}, r.recipient_id) AS recipient, r.status, r.at FROM receipts r
      LEFT JOIN contacts p ON p.id = r.recipient_id WHERE r.message_id = ?`, id),
    media: one(db, 'SELECT mime, size, filename, seconds, path IS NOT NULL AS downloaded FROM media WHERE message_id = ?', id) ?? null,
    quoted: row.quotedId
      ? one(db, `${messageSelect} WHERE m.conversation_id = ? AND m.provider_msg_id = ?`, row.conversationId, row.quotedId) ?? null
      : null,
    revisions: all(db, 'SELECT body, replaced_at AS replacedAt FROM message_revisions WHERE message_id = ? ORDER BY replaced_at', id)
  }
}

export function getContext(db: Db, id: number, before = 10, after = 10) {
  const target = one<any>(db, `${messageSelect} WHERE m.id = ?`, id)
  if (!target) throw new NotFound('message not found')
  const side = (compare: '<' | '>', order: 'ASC' | 'DESC', count: number) => count <= 0 ? [] : all<any>(db,
    `${messageSelect} WHERE m.conversation_id = ? AND (m.sent_at, m.id) ${compare} (?, ?)
     ORDER BY m.sent_at ${order}, m.id ${order} LIMIT ?`, target.conversationId, target.sentAt, target.id, Math.min(count, 100))
  return { messages: [...side('<', 'DESC', before).reverse(), target, ...side('>', 'ASC', after)], targetId: id }
}

export function stats(db: Db) {
  return one<{ conversations: number, messages: number, newest: number | null, oldest: number | null }>(db,
    `SELECT (SELECT count(*) FROM conversations) AS conversations, count(*) AS messages,
     max(sent_at) AS newest, min(sent_at) AS oldest FROM messages`)!
}
