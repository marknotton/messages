import { type FormEvent, useEffect, useState } from 'react'
import type { Target } from './App.tsx'
import { api, useApi, when } from './api.ts'
import { MessageList } from './MessageList.tsx'
import { Drafts } from './Drafts.tsx'

function Thread({ target, select }: { target: Target, select: (target: Target) => void }) {
  const { conversationId, messageId } = target
  const [find, setFind] = useState('')
  const [text, setText] = useState('')
  const [older, setOlder] = useState<any[]>([])
  const [cursor, setCursor] = useState<string | null>()

  const path = messageId ? `/messages/${messageId}/context?before=25&after=25`
    : `/conversations/${conversationId}/messages?limit=50${find ? `&q=${encodeURIComponent(find)}` : ''}`
  const { data, reload } = useApi(path, older.length ? 0 : 5000)
  const { data: chat, reload: reloadChat } = useApi(`/conversations/${conversationId}`)

  useEffect(() => { setOlder([]); setCursor(undefined) }, [path])
  if (!data || !chat) return <p>Loading…</p>

  // Lists come newest first, context comes oldest first
  const messages = messageId ? data.messages
    : [...new Map([...older, ...data.messages].map((m) => [m.id, m])).values()].sort((a, b) => a.sentAt - b.sentAt || a.id - b.id)
  const next = cursor === undefined ? data.nextCursor : cursor

  const loadOlder = async () => {
    const page = await api(`${path}&cursor=${next}`)
    // Keep what's on screen: the newest page stops refreshing once you scroll back
    setOlder((rows) => [...(rows.length ? rows : data.messages), ...page.messages])
    setCursor(page.nextCursor)
  }

  const draft = async (event: FormEvent) => {
    event.preventDefault()
    try {
      await api('/sends', 'POST', { conversationId, body: text, idempotencyKey: crypto.randomUUID?.() ?? `${Date.now()}-${Math.random()}` })
      setText('')
    } catch (e) {
      alert((e as Error).message)
    }
  }

  const rename = async () => {
    const alias = prompt('Display name', chat.name)
    if (alias === null) return
    await api(`/conversations/${conversationId}`, 'PATCH', { alias }).catch((e) => alert(e.message))
    reloadChat()
  }

  const rule = async (value: string) => {
    await api(`/conversations/${conversationId}/send-rule`, 'PUT', { rule: value || null })
    reloadChat()
  }

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <strong>{chat.name}</strong>
        <span className="text-xs opacity-60">{chat.phone} · {chat.messageCount} messages</span>
        {chat.kind !== 'group' && <button onClick={rename}>Rename</button>}
        <select value={chat.sendRule ?? ''} onChange={(e) => rule(e.target.value)}>
          <option value="">No send rule</option>
          <option value="allow">Allow sending</option>
          <option value="block">Block sending</option>
        </select>
        <input className="ml-auto" placeholder="Search this chat" value={find} onChange={(e) => { setFind(e.target.value); select({ conversationId }) }} />
      </div>
      {messageId && <button className="mb-2" onClick={() => select({ conversationId })}>Show latest</button>}
      {!messageId && next && <button className="mb-2" onClick={loadOlder}>Older messages</button>}
      <MessageList messages={messages} highlight={messageId} onPick={(m) => select({ conversationId, messageId: m.id })} />
      <Drafts />
      <form onSubmit={draft} className="mt-3 flex gap-2">
        <textarea className="flex-1" rows={2} placeholder="Write a message (you confirm before it sends)" value={text} onChange={(e) => setText(e.target.value)} />
        <button disabled={!text.trim()} onClick={() => setTimeout(reload, 1500)}>Draft</button>
      </form>
    </div>
  )
}

export function Chats({ target, select }: { target?: Target, select: (target: Target) => void }) {
  const [q, setQ] = useState('')
  const { data } = useApi(`/conversations?limit=200${q ? `&q=${encodeURIComponent(q)}` : ''}`, 10000)

  return (
    <div className="grid gap-4 md:grid-cols-[18rem_1fr]">
      <aside className={target ? 'max-md:max-h-48 overflow-y-auto' : ''}>
        <input className="mb-2 w-full" placeholder="Find a chat" value={q} onChange={(e) => setQ(e.target.value)} />
        <ul>
          {data?.conversations.map((c: any) => (
            <li key={c.id}>
              <button className={`mb-1 w-full text-left ${c.id === target?.conversationId ? 'bg-zinc-100 dark:bg-zinc-800' : ''}`} onClick={() => select({ conversationId: c.id })}>
                <div className="truncate font-medium">{c.name}</div>
                <div className="truncate text-xs opacity-60">{c.preview}</div>
                <div className="text-xs opacity-40">{when(c.lastMessageAt)} · {c.messageCount}</div>
              </button>
            </li>
          ))}
        </ul>
      </aside>
      {target ? <Thread key={target.conversationId} target={target} select={select} /> : <p className="opacity-60">Pick a chat</p>}
    </div>
  )
}
