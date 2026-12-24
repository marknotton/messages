import { type FormEvent, useState } from 'react'
import type { Target } from './App.tsx'
import { useApi } from './api.ts'
import { MessageList } from './MessageList.tsx'

const fields = { q: '', contact: '', type: '', direction: '', kind: '', from: '', to: '' }

export function Search({ open }: { open: (target: Target) => void }) {
  const [form, setForm] = useState(fields)
  const [phrase, setPhrase] = useState(false)
  const [query, setQuery] = useState<string | null>(null)
  const [cursor, setCursor] = useState('')
  const { data, error } = useApi(query === null ? null : `/messages?${query}${cursor ? `&cursor=${cursor}` : ''}`)

  const input = (name: keyof typeof fields) => ({
    value: form[name],
    onChange: (e: { target: { value: string } }) => setForm({ ...form, [name]: e.target.value })
  })

  const submit = (event: FormEvent) => {
    event.preventDefault()
    const params = new URLSearchParams(Object.entries(form).filter(([, v]) => v))
    if (form.to) params.set('to', `${form.to}T23:59:59`)
    if (form.from) params.set('from', `${form.from}T00:00:00`)
    if (phrase) params.set('phrase', 'true')
    setCursor('')
    setQuery(params.toString())
  }

  return (
    <>
      <form onSubmit={submit} className="mb-4 flex flex-wrap items-center gap-2">
        <input className="min-w-60 flex-1" placeholder="Search messages" autoFocus {...input('q')} />
        <label><input type="checkbox" checked={phrase} onChange={(e) => setPhrase(e.target.checked)} /> exact phrase</label>
        <input placeholder="Name or number" {...input('contact')} />
        <select {...input('kind')}><option value="">All chats</option><option value="direct">Direct</option><option value="group">Groups</option></select>
        <select {...input('direction')}><option value="">Both ways</option><option value="in">Received</option><option value="out">Sent</option></select>
        <select {...input('type')}>
          <option value="">Any type</option>
          {['text', 'image', 'video', 'voice', 'audio', 'document', 'location', 'contact', 'poll', 'sticker'].map((t) => <option key={t}>{t}</option>)}
        </select>
        <input type="date" {...input('from')} />
        <input type="date" {...input('to')} />
        <button>Search</button>
      </form>
      <p className="text-red-600">{error}</p>
      {data && !data.messages.length && <p className="opacity-60">Nothing found</p>}
      <MessageList showChat messages={data?.messages ?? []} onPick={(m) => open({ conversationId: m.conversationId, messageId: m.id })} />
      {data?.nextCursor && <button className="mt-3" onClick={() => setCursor(data.nextCursor)}>Older results</button>}
    </>
  )
}
