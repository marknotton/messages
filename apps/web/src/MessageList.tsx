import { when } from './api.ts'

export function MessageList({ messages, highlight, onPick, showChat }: {
  messages: any[]
  highlight?: number
  onPick?: (message: any) => void
  showChat?: boolean
}) {
  return (
    <ul className="flex flex-col gap-2">
      {messages.map((m) => (
        <li key={m.id} className={m.direction === 'out' ? 'self-end text-right' : 'self-start'}>
          <div
            onClick={() => onPick?.(m)}
            className={`inline-block max-w-xl rounded-lg px-3 py-2 text-left whitespace-pre-wrap break-words ${m.direction === 'out' ? 'bg-emerald-100 dark:bg-emerald-950' : 'bg-zinc-100 dark:bg-zinc-900'} ${m.id === highlight ? 'ring-2 ring-amber-500' : ''} ${onPick ? 'cursor-pointer' : ''}`}
          >
            <div className="text-xs opacity-60">{showChat && m.conversation !== m.sender && `${m.conversation} · `}{m.sender} · {when(m.sentAt)}</div>
            {m.type !== 'text' && (
              <a className="block text-sm underline" href={`/api/v1/media/${m.id}`} onClick={(e) => e.stopPropagation()}>[{m.type}]</a>
            )}
            <div className={m.deletedAt ? 'line-through opacity-60' : ''}>{m.body}</div>
            <div className="text-xs opacity-60">{[m.editedAt && 'edited', m.deletedAt && 'deleted', m.direction === 'out' && m.status].filter(Boolean).join(' · ')}</div>
          </div>
        </li>
      ))}
    </ul>
  )
}
