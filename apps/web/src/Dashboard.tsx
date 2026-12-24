import type { Target } from './App.tsx'
import { useApi, when } from './api.ts'
import { MessageList } from './MessageList.tsx'
import { Drafts } from './Drafts.tsx'

export function Dashboard({ open }: { open: (target: Target) => void }) {
  const { data: status, error } = useApi('/status', 5000)
  const { data: recent } = useApi('/messages?limit=20', 10000)
  if (!status) return <p>{error || 'Loading…'}</p>

  return (
    <>
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {[['Connection', status.status], ['Last sync', when(status.lastSyncAt)], ['Conversations', status.conversations], ['Messages', status.messages]].map(([label, value]) => (
          <div key={label} className="rounded border border-zinc-200 p-3 dark:border-zinc-800">
            <dt className="text-xs opacity-60">{label}</dt>
            <dd className="text-lg">{value}</dd>
          </div>
        ))}
      </dl>
      {status.detail && <p className="mt-2 text-amber-600">{status.detail}</p>}
      <Drafts />
      <h2>Recent messages</h2>
      <MessageList showChat messages={[...(recent?.messages ?? [])]} onPick={(m) => open({ conversationId: m.conversationId, messageId: m.id })} />
    </>
  )
}
