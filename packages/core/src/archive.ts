import { all, emit, one, run, tx, type Db } from './db.ts'
import type { ChatData, ContactData, MessageData, MessageStatus, ProviderChange } from './provider.ts'

const statusRank: Record<MessageStatus, number> = { failed: 0, sent: 1, delivered: 2, read: 3, played: 4 }

// Status only ever moves forward, and only a receipt moves it
export function advance(current: string | null, next: MessageStatus) {
  if (!current) return next
  if (next === 'failed') return current === 'failed' || current === 'sent' ? 'failed' : current
  return statusRank[next] > statusRank[current as MessageStatus] ? next : current
}

const phoneOf = (id: string) => (id.endsWith('@s.whatsapp.net') ? `+${id.split('@')[0]}` : null)

export function createArchive(db: Db, provider = 'whatsapp') {
  let selfIds: string[] = []

  const resolve = (id: string) => one<{ id: string }>(db, 'SELECT id FROM id_map WHERE alt_id = ?', id)?.id ?? id

  // Records that two ids are the same chat or person, merging anything already stored apart
  const link = (a: string, b: string) => {
    if (!a || !b || a === b) return
    // Prefer the phone number id as the canonical one
    const [first, second] = [resolve(a), resolve(b)]
    if (first === second) return
    const keep = phoneOf(first) ? first : phoneOf(second) ? second : first
    const drop = keep === first ? second : first

    run(db, 'INSERT INTO id_map (alt_id, id) VALUES (?, ?) ON CONFLICT (alt_id) DO UPDATE SET id = excluded.id', drop, keep)
    run(db, 'UPDATE id_map SET id = ? WHERE id = ?', keep, drop)

    const old = one<any>(db, 'SELECT * FROM contacts WHERE id = ?', drop)
    if (old) {
      run(db, 'INSERT OR IGNORE INTO contacts (id, phone) VALUES (?, ?)', keep, phoneOf(keep))
      run(db, `UPDATE contacts SET saved_name = coalesce(saved_name, ?), push_name = coalesce(push_name, ?),
        alias = coalesce(alias, ?) WHERE id = ?`, old.saved_name, old.push_name, old.alias, keep)
      run(db, 'DELETE FROM contacts WHERE id = ?', drop)
    }
    run(db, 'UPDATE OR IGNORE messages SET sender_id = ? WHERE sender_id = ?', keep, drop)

    const from = one<any>(db, 'SELECT * FROM conversations WHERE provider = ? AND chat_id = ?', provider, drop)
    if (!from) return
    const into = one<any>(db, 'SELECT * FROM conversations WHERE provider = ? AND chat_id = ?', provider, keep)
    if (!into) {
      run(db, 'UPDATE conversations SET chat_id = ? WHERE id = ?', keep, from.id)
      return
    }
    // Anything that exists in both stays with the target, the rest moves over
    run(db, 'UPDATE OR IGNORE messages SET conversation_id = ? WHERE conversation_id = ?', into.id, from.id)
    run(db, 'UPDATE outbox SET conversation_id = ? WHERE conversation_id = ?', into.id, from.id)
    run(db, 'UPDATE OR IGNORE send_rules SET conversation_id = ? WHERE conversation_id = ?', into.id, from.id)
    run(db, 'DELETE FROM conversations WHERE id = ?', from.id)
    touch(into.id)
  }

  const touch = (conversationId: number) => run(db,
    'UPDATE conversations SET last_message_at = (SELECT max(sent_at) FROM messages WHERE conversation_id = ?1) WHERE id = ?1',
    conversationId)

  const conversation = (chatId: string, title?: string) => {
    const id = resolve(chatId)
    const kind = selfIds.includes(chatId) || selfIds.includes(id) ? 'self' : id.endsWith('@g.us') ? 'group' : 'direct'
    run(db, `INSERT INTO conversations (provider, chat_id, kind, title) VALUES (?, ?, ?, ?)
      ON CONFLICT (provider, chat_id) DO UPDATE SET title = coalesce(excluded.title, title),
      kind = CASE WHEN excluded.kind = 'self' THEN 'self' ELSE kind END`, provider, id, kind, title ?? null)
    // So the phone number is searchable before any name turns up
    if (kind !== 'group') run(db, 'INSERT OR IGNORE INTO contacts (id, phone) VALUES (?, ?)', id, phoneOf(id))
    return one<{ id: number }>(db, 'SELECT id FROM conversations WHERE provider = ? AND chat_id = ?', provider, id)!.id
  }

  const contact = ({ id, altId, savedName, pushName }: ContactData) => {
    if (altId) link(id, altId)
    if (id.endsWith('@g.us') || (altId && altId.endsWith('@g.us'))) return
    const canonical = resolve(id)
    run(db, `INSERT INTO contacts (id, phone, saved_name, push_name) VALUES (?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET saved_name = coalesce(excluded.saved_name, saved_name),
      push_name = coalesce(excluded.push_name, push_name)`, canonical, phoneOf(canonical), savedName ?? null, pushName ?? null)
  }

  const chat = ({ id, altId, title, isGroup }: ChatData) => {
    if (altId) link(id, altId)
    const conversationId = conversation(id, isGroup ? title : undefined)
    if (!isGroup && title) contact({ id, savedName: title })
    return conversationId
  }

  const find = (chatId: string, messageId: string) => one<any>(db,
    `SELECT m.* FROM messages m JOIN conversations c ON c.id = m.conversation_id
     WHERE c.provider = ? AND c.chat_id = ? AND m.provider_msg_id = ?`, provider, resolve(chatId), messageId)

  const message = (data: MessageData, live: boolean) => {
    if (data.chatAltId) link(data.chatId, data.chatAltId)
    if (data.senderId && data.senderAltId) link(data.senderId, data.senderAltId)
    const conversationId = conversation(data.chatId)
    const senderId = data.senderId ? resolve(data.senderId) : null
    if (senderId && data.senderName) contact({ id: senderId, pushName: data.senderName })

    const direction = data.fromMe ? 'out' : 'in'
    const existing = one<any>(db, 'SELECT * FROM messages WHERE conversation_id = ? AND provider_msg_id = ?', conversationId, data.id)
      // An imported line that turns out to be this message gets upgraded, not duplicated
      ?? (data.body ? one<any>(db, `SELECT * FROM messages WHERE conversation_id = ? AND source = 'import'
        AND direction = ? AND body = ? AND sent_at BETWEEN ? AND ? ORDER BY abs(sent_at - ?) LIMIT 1`,
        conversationId, direction, data.body, data.sentAt - 120_000, data.sentAt + 120_000, data.sentAt) : undefined)

    if (existing) {
      const fromImport = existing.source === 'import'
      run(db, `UPDATE messages SET provider_msg_id = ?, body = coalesce(body, ?), sender_id = coalesce(sender_id, ?),
        quoted_msg_id = coalesce(quoted_msg_id, ?), status = ?, sent_at = ?, source = ? WHERE id = ?`,
        data.id, existing.deleted_at || existing.edited_at ? null : data.body, senderId, data.quotedId ?? null,
        data.status ? advance(existing.status, data.status) : existing.status,
        fromImport ? data.sentAt : existing.sent_at, fromImport ? (live ? 'live' : 'history') : existing.source, existing.id)
      return existing.id as number
    }

    const { lastInsertRowid } = run(db, `INSERT INTO messages (conversation_id, provider_msg_id, sender_id, sender_name,
      direction, type, body, quoted_msg_id, sent_at, status, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      conversationId, data.id, senderId, data.senderName ?? null, direction, data.type, data.body,
      data.quotedId ?? null, data.sentAt, data.status ?? null, live ? 'live' : 'history')
    const rowId = Number(lastInsertRowid)

    if (data.media) {
      run(db, 'INSERT INTO media (message_id, mime, size, filename, seconds) VALUES (?, ?, ?, ?, ?)',
        rowId, data.media.mime, data.media.size, data.media.filename, data.media.seconds)
    }
    run(db, 'UPDATE conversations SET last_message_at = max(coalesce(last_message_at, 0), ?) WHERE id = ?', data.sentAt, conversationId)

    // History syncs would flood webhooks, so only live traffic raises events
    if (live) {
      emit(db, data.fromMe ? 'message.sent' : 'message.received', { messageId: rowId, conversationId, type: data.type })
    }
    return rowId
  }

  const apply = (change: ProviderChange) => {
    switch (change.kind) {
      case 'link': return link(change.id, change.altId)
      case 'contact': return contact(change.contact)
      case 'chat': return void chat(change.chat)
      case 'message': return void message(change.message, change.live)
    }

    const row = find(change.chatId, change.id)
    if (!row) return
    const base = { messageId: row.id, conversationId: row.conversation_id }

    if (change.kind === 'media') {
      run(db, 'UPDATE media SET path = ? WHERE message_id = ?', change.path, row.id)
    } else if (change.kind === 'edit') {
      if (row.body === change.body || row.deleted_at) return
      run(db, 'INSERT INTO message_revisions (message_id, body, replaced_at) VALUES (?, ?, ?)', row.id, row.body, change.at)
      run(db, 'UPDATE messages SET body = ?, edited_at = ? WHERE id = ?', change.body, change.at, row.id)
      emit(db, 'message.edited', base)
    } else if (change.kind === 'delete') {
      if (row.deleted_at) return
      // Keeps the text: it's your archive. KEEP_DELETED=false purges instead
      run(db, 'UPDATE messages SET deleted_at = ? WHERE id = ?', change.at, row.id)
      if (process.env.KEEP_DELETED === 'false') {
        run(db, 'UPDATE messages SET body = NULL WHERE id = ?', row.id)
        run(db, 'DELETE FROM message_revisions WHERE message_id = ?', row.id)
      }
      emit(db, 'message.deleted', base)
    } else if (change.kind === 'reaction') {
      const sender = change.senderId ? resolve(change.senderId) : 'me'
      if (change.emoji) {
        run(db, `INSERT INTO reactions (message_id, sender_id, emoji, reacted_at) VALUES (?, ?, ?, ?)
          ON CONFLICT (message_id, sender_id) DO UPDATE SET emoji = excluded.emoji, reacted_at = excluded.reacted_at`,
          row.id, sender, change.emoji, change.at)
      } else {
        run(db, 'DELETE FROM reactions WHERE message_id = ? AND sender_id = ?', row.id, sender)
      }
      emit(db, 'reaction', base)
    } else if (change.kind === 'receipt') {
      if (change.recipientId) {
        const recipient = resolve(change.recipientId)
        const current = one<{ status: string }>(db, 'SELECT status FROM receipts WHERE message_id = ? AND recipient_id = ?', row.id, recipient)
        run(db, `INSERT INTO receipts (message_id, recipient_id, status, at) VALUES (?, ?, ?, ?)
          ON CONFLICT (message_id, recipient_id) DO UPDATE SET status = excluded.status, at = excluded.at`,
          row.id, recipient, advance(current?.status ?? null, change.status), change.at)
      }
      const next = advance(row.status, change.status)
      if (next === row.status) return
      run(db, 'UPDATE messages SET status = ? WHERE id = ?', next, row.id)
      if (row.direction === 'out') emit(db, 'message.status', { ...base, status: next })
    }
  }

  return {
    apply: (changes: ProviderChange[]) => tx(db, () => changes.forEach(apply)),
    setSelf: (ids: string[]) => tx(db, () => {
      selfIds = ids
      if (ids.length > 1) link(ids[0], ids[1])
      // The "Message yourself" chat always exists so test sends have a target
      conversation(ids[0])
    }),
    link: (a: string, b: string) => tx(db, () => link(a, b)),
    resolve,
    unlinkedLids: () => all<{ chat_id: string }>(db,
      `SELECT chat_id FROM conversations WHERE provider = ? AND chat_id LIKE '%@lid'
       UNION SELECT DISTINCT sender_id FROM messages WHERE sender_id LIKE '%@lid'`, provider).map((r) => r.chat_id)
  }
}
