import { createHmac } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import { all, getMessage, getSend, one, run, type Db } from '@messages/core'

interface EventRow { id: number, type: string, at: number, data: string }

// Events only carry ids. Names and text are looked up when they go out
function payload(db: Db, event: EventRow, includeBody: boolean) {
  const data = JSON.parse(event.data)
  try {
    if (data.messageId) {
      const message = getMessage(db, data.messageId)
      Object.assign(data, {
        conversation: message.conversation, sender: message.sender, direction: message.direction,
        sentAt: message.sentAt, ...(includeBody ? { body: message.body } : {})
      })
    }
    if (data.sendId) {
      const send = getSend(db, data.sendId)
      Object.assign(data, { recipient: send.recipient, state: send.state, ...(includeBody ? { body: send.body } : {}) })
    }
  } catch {
    // Deleted since the event was raised
  }
  return { id: event.id, type: event.type, at: event.at, data }
}

const matches = (wanted: string[], type: string) => wanted.includes('*') || wanted.includes(type)

export function createDispatcher(db: Db) {
  const streams = new Set<ServerResponse>()
  const delivering = new Set<number>()
  let last = one<{ id: number }>(db, 'SELECT coalesce(max(id), 0) AS id FROM events')!.id

  const deliver = async (hook: any) => {
    if (delivering.has(hook.id) || hook.retry_at > Date.now()) return
    delivering.add(hook.id)
    try {
      const wanted: string[] = JSON.parse(hook.events)
      for (const event of all<EventRow>(db, 'SELECT * FROM events WHERE id > ? ORDER BY id LIMIT 50', hook.last_event_id)) {
        if (matches(wanted, event.type)) {
          const body = JSON.stringify(payload(db, event, Boolean(hook.include_body)))
          const timestamp = String(Math.floor(Date.now() / 1000))
          const signature = createHmac('sha256', hook.secret).update(`${timestamp}.${body}`).digest('hex')
          const response = await fetch(hook.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-messages-timestamp': timestamp, 'x-messages-signature': `sha256=${signature}` },
            body,
            redirect: 'error',
            signal: AbortSignal.timeout(10_000)
          })
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
        }
        run(db, 'UPDATE webhooks SET last_event_id = ?, failures = 0, retry_at = 0, last_error = NULL WHERE id = ?', event.id, hook.id)
      }
    } catch (error) {
      const failures = hook.failures + 1
      run(db, 'UPDATE webhooks SET failures = ?, retry_at = ?, last_error = ? WHERE id = ?',
        failures, Date.now() + Math.min(5000 * 2 ** failures, 900_000), (error as Error).message, hook.id)
    } finally {
      delivering.delete(hook.id)
    }
  }

  const tick = async () => {
    for (const event of all<EventRow>(db, 'SELECT * FROM events WHERE id > ? ORDER BY id LIMIT 200', last)) {
      last = event.id
      const data = `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(payload(db, event, false))}\n\n`
      for (const stream of streams) stream.write(data)
    }
    await Promise.all(all<any>(db, 'SELECT * FROM webhooks').map(deliver))
    // A week is plenty for a webhook target to come back
    run(db, 'DELETE FROM events WHERE at < ?', Date.now() - 7 * 86_400_000)
  }

  return {
    tick,
    stream: (response: ServerResponse) => {
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
      response.write(': connected\n\n')
      streams.add(response)
      response.on('close', () => streams.delete(response))
    }
  }
}
