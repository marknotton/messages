import { all, audit, emit, getState, one, run, setState, tx, type Db } from './db.ts'
import { getConversation } from './queries.ts'

export class SendError extends Error {
  status: number
  constructor(message: string, status = 403) {
    super(message)
    this.status = status
  }
}

const CONFIRM_WINDOW = 15 * 60_000
const HOURLY_LIMIT = () => Number(process.env.SEND_HOURLY_LIMIT ?? 10)

export const sendingSettings = (db: Db) => ({
  // Only the environment can turn sending on. The UI can't override it
  enabled: process.env.SENDING_ENABLED === 'true',
  testMode: getState(db, 'test_mode') !== 'off',
  hourlyLimit: HOURLY_LIMIT()
})

export const setTestMode = (db: Db, on: boolean) => setState(db, 'test_mode', on ? 'on' : 'off')

export function setSendRule(db: Db, conversationId: number, rule: 'allow' | 'block' | null) {
  getConversation(db, conversationId)
  run(db, 'DELETE FROM send_rules WHERE conversation_id = ?', conversationId)
  if (rule) run(db, 'INSERT INTO send_rules (conversation_id, rule) VALUES (?, ?)', conversationId, rule)
}

export function checkPolicy(db: Db, conversationId: number) {
  const { enabled, testMode } = sendingSettings(db)
  if (!enabled) throw new SendError('sending is disabled (set SENDING_ENABLED=true)')
  const conversation = getConversation(db, conversationId)
  if (conversation.sendRule === 'block') throw new SendError('recipient is blocked')
  if (testMode && conversation.kind !== 'self') throw new SendError('test mode only allows your "Message yourself" chat')
  if (conversation.kind !== 'self' && conversation.sendRule !== 'allow') throw new SendError('recipient is not on the allowlist')
  return conversation
}

const select = `SELECT id, idempotency_key AS idempotencyKey, conversation_id AS conversationId, body, state,
  requested_by AS requestedBy, provider_msg_id AS providerMessageId, error,
  created_at AS createdAt, confirmed_at AS confirmedAt, sent_at AS sentAt FROM outbox`

export function getSend(db: Db, id: number) {
  const row = one<any>(db, `${select} WHERE id = ?`, id)
  if (!row) throw new SendError('send not found', 404)
  if (row.state === 'awaiting_confirmation' && Date.now() - row.createdAt > CONFIRM_WINDOW) {
    run(db, "UPDATE outbox SET state = 'expired' WHERE id = ?", id)
    row.state = 'expired'
  }
  const status = row.providerMessageId
    ? one<{ status: string | null }>(db, 'SELECT status FROM messages WHERE conversation_id = ? AND provider_msg_id = ?',
      row.conversationId, row.providerMessageId)?.status
    : null
  const conversation = getConversation(db, row.conversationId)
  // "accepted" until a receipt says otherwise
  return { ...row, recipient: conversation.name, deliveryStatus: status ?? (row.state === 'sent' || row.state === 'sending' || row.state === 'approved' ? 'accepted' : null) }
}

export const listSends = (db: Db) =>
  all<{ id: number }>(db, 'SELECT id FROM outbox ORDER BY id DESC LIMIT 50').map(({ id }) => getSend(db, id))

export interface Draft { conversationId: number, body: string, idempotencyKey: string, actor: string }

export function draftSend(db: Db, { conversationId, body, idempotencyKey, actor }: Draft) {
  return tx(db, () => {
    const existing = one<any>(db, `${select} WHERE idempotency_key = ?`, idempotencyKey)
    if (existing) {
      if (existing.conversationId !== conversationId || existing.body !== body) {
        throw new SendError('idempotency key already used for a different message', 409)
      }
      return getSend(db, existing.id)
    }
    checkPolicy(db, conversationId)
    const { lastInsertRowid } = run(db, `INSERT INTO outbox (idempotency_key, conversation_id, body, requested_by, state, created_at)
      VALUES (?, ?, ?, ?, 'awaiting_confirmation', ?)`, idempotencyKey, conversationId, body, actor, Date.now())
    const id = Number(lastInsertRowid)
    audit(db, actor, 'send.draft', `send:${id}`)
    emit(db, 'send.awaiting_confirmation', { sendId: id, conversationId })
    return getSend(db, id)
  })
}

export function confirmSend(db: Db, id: number, actor: string) {
  return tx(db, () => {
    const send = getSend(db, id)
    // Confirming twice returns the same result, it never sends twice
    if (['approved', 'sending', 'sent'].includes(send.state)) return send
    if (send.state !== 'awaiting_confirmation') throw new SendError(`send is ${send.state}`, 409)
    checkPolicy(db, send.conversationId)
    const recent = one<{ n: number }>(db, 'SELECT count(*) AS n FROM outbox WHERE confirmed_at > ?', Date.now() - 3_600_000)!.n
    if (recent >= HOURLY_LIMIT()) throw new SendError('hourly send limit reached', 429)
    run(db, "UPDATE outbox SET state = 'approved', confirmed_at = ? WHERE id = ?", Date.now(), id)
    audit(db, actor, 'send.confirm', `send:${id}`)
    return getSend(db, id)
  })
}

export function cancelSend(db: Db, id: number, actor: string) {
  return tx(db, () => {
    const send = getSend(db, id)
    if (send.state !== 'awaiting_confirmation') throw new SendError(`send is ${send.state}`, 409)
    run(db, "UPDATE outbox SET state = 'rejected' WHERE id = ?", id)
    audit(db, actor, 'send.cancel', `send:${id}`)
    return getSend(db, id)
  })
}
