import { api, useApi } from './api.ts'

// Messages waiting for you to press send
export function Drafts() {
  const { data, reload } = useApi('/sends', 5000)
  const waiting = data?.sends.filter((s: any) => s.state === 'awaiting_confirmation') ?? []
  if (!waiting.length) return null

  const act = (id: number, action: string) => api(`/sends/${id}/${action}`, 'POST').catch((e) => alert(e.message)).finally(reload)

  return (
    <>
      <h2>Waiting for your confirmation</h2>
      {waiting.map((s: any) => (
        <div key={s.id} className="mb-2 rounded border border-amber-500 p-3">
          <div className="text-xs opacity-60">To {s.recipient}, drafted by {s.requestedBy}</div>
          <div className="my-2 whitespace-pre-wrap">{s.body}</div>
          <button onClick={() => act(s.id, 'confirm')}>Send</button>{' '}
          <button onClick={() => act(s.id, 'cancel')}>Discard</button>
        </div>
      ))}
    </>
  )
}
