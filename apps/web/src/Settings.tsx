import { type FormEvent, useState } from 'react'
import { api, useApi, when } from './api.ts'

const run = (work: Promise<unknown>, then?: () => void) => work.then(then).catch((e) => alert(e.message))

function Connection() {
  const { data } = useApi('/connection/qr', 3000)
  const logout = () => {
    if (prompt('This unlinks WhatsApp. Type DELETE to confirm') !== 'DELETE') return
    run(api('/connection/logout', 'POST', { confirm: 'DELETE' }))
  }

  return (
    <section>
      <h2>Connection: {data?.status}</h2>
      {data?.qr && (
        <>
          <p>On your phone: WhatsApp, Settings, Linked devices, Link a device</p>
          <img src={data.qr} alt="pairing QR" className="my-2 rounded bg-white p-2" />
        </>
      )}
      <button onClick={() => run(api('/connection/reconnect', 'POST'))}>Reconnect</button>{' '}
      <button onClick={logout}>Unlink</button>
    </section>
  )
}

function Sending() {
  const { data, reload } = useApi('/status')
  const { data: chats } = useApi('/conversations?limit=200')
  if (!data) return null
  const { enabled, testMode, hourlyLimit } = data.sending

  return (
    <section>
      <h2>Sending</h2>
      <p>{enabled ? `On, at most ${hourlyLimit} an hour, every message needs your confirmation.` : 'Off. Set SENDING_ENABLED=true on the server to turn it on.'}</p>
      <label><input type="checkbox" checked={testMode} onChange={(e) => run(api('/settings/test-mode', 'PUT', { on: e.target.checked }), reload)} /> Test mode: only your “Message yourself” chat</label>
      <p className="mt-2 text-sm">Allowed: {chats?.conversations.filter((c: any) => c.sendRule === 'allow').map((c: any) => c.name).join(', ') || 'nobody'}</p>
      <p className="text-sm">Blocked: {chats?.conversations.filter((c: any) => c.sendRule === 'block').map((c: any) => c.name).join(', ') || 'nobody'}</p>
      <p className="text-xs opacity-60">Change these from the chat itself.</p>
    </section>
  )
}

function Tokens() {
  const { data, reload } = useApi('/tokens')
  const { data: connections, reload: reloadConnections } = useApi('/connections')
  const [name, setName] = useState('')
  const [scopes, setScopes] = useState<string[]>(['read'])

  const create = async (event: FormEvent) => {
    event.preventDefault()
    run(api('/tokens', 'POST', { name, scopes }).then((r) => prompt('Copy this now, it is not shown again', r.token)), reload)
  }

  return (
    <section>
      <h2>API tokens</h2>
      <form onSubmit={create} className="flex flex-wrap gap-3">
        <input placeholder="Name" value={name} onChange={(e) => setName(e.target.value)} required />
        {['read', 'send:draft', 'send:confirm', 'events', 'admin'].map((scope) => (
          <label key={scope}><input type="checkbox" checked={scopes.includes(scope)} onChange={(e) => setScopes(e.target.checked ? [...scopes, scope] : scopes.filter((s) => s !== scope))} /> {scope}</label>
        ))}
        <button disabled={!scopes.length}>Create</button>
      </form>
      <ul className="mt-2">
        {data?.tokens.map((t: any) => (
          <li key={t.id} className="py-1">{t.name} <span className="text-xs opacity-60">{t.scopes}, last used {when(t.lastUsedAt)}</span> <button onClick={() => run(api(`/tokens/${t.id}`, 'DELETE'), reload)}>Revoke</button></li>
        ))}
      </ul>
      <h2>Connected AI apps</h2>
      {!connections?.connections.length && <p className="opacity-60">None</p>}
      <ul>
        {connections?.connections.map((c: any) => (
          <li key={c.id} className="py-1">{c.name} <span className="text-xs opacity-60">{c.scopes}, last refreshed {when(c.usedAt)}</span> <button onClick={() => run(api(`/connections/${c.id}`, 'DELETE'), reloadConnections)}>Disconnect</button></li>
        ))}
      </ul>
    </section>
  )
}

function Webhooks() {
  const { data, reload } = useApi('/webhooks')
  const [url, setUrl] = useState('')
  const [includeBody, setIncludeBody] = useState(false)

  const add = (event: FormEvent) => {
    event.preventDefault()
    run(api('/webhooks', 'POST', { url, includeBody, events: ['message.received', 'connection.needs_pairing', 'send.awaiting_confirmation'] })
      .then((r) => prompt('Signing secret, shown once', r.secret)), reload)
  }

  return (
    <section>
      <h2>Webhooks</h2>
      <form onSubmit={add} className="flex flex-wrap gap-2">
        <input className="min-w-80" type="url" placeholder="http://homeassistant.local:8123/api/webhook/…" value={url} onChange={(e) => setUrl(e.target.value)} required />
        <label><input type="checkbox" checked={includeBody} onChange={(e) => setIncludeBody(e.target.checked)} /> include message text</label>
        <button>Add</button>
      </form>
      <ul className="mt-2">
        {data?.webhooks.map((w: any) => (
          <li key={w.id} className="py-1 break-all">{w.url} <span className="text-xs text-red-600">{w.lastError}</span> <button onClick={() => run(api(`/webhooks/${w.id}`, 'DELETE'), reload)}>Remove</button></li>
        ))}
      </ul>
    </section>
  )
}

function Import() {
  const { data } = useApi('/conversations?limit=200')
  const [conversationId, setConversationId] = useState('')
  const [myName, setMyName] = useState('')
  const [file, setFile] = useState<File>()
  const [result, setResult] = useState('')

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setResult('Importing…')
    try {
      const r = await api(`/imports?${new URLSearchParams({ conversationId, myName })}`, 'POST', await file!.text(), 'text/plain')
      setResult(`${r.inserted} added, ${r.duplicates} already there`)
    } catch (e) {
      setResult((e as Error).message)
    }
  }

  return (
    <section>
      <h2>Import a chat export</h2>
      <form onSubmit={submit} className="flex flex-wrap gap-2">
        <select value={conversationId} onChange={(e) => setConversationId(e.target.value)} required>
          <option value="">Which chat?</option>
          {data?.conversations.map((c: any) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
        <input placeholder="Your name as it appears in the file" value={myName} onChange={(e) => setMyName(e.target.value)} required />
        <input type="file" accept=".txt" onChange={(e) => setFile(e.target.files?.[0])} required />
        <button>Import</button>
      </form>
      <p>{result}</p>
    </section>
  )
}

function Data() {
  const { data } = useApi('/audit')
  const wipe = () => {
    if (prompt('This deletes every stored message. Type DELETE to confirm') !== 'DELETE') return
    run(api('/archive', 'DELETE', { confirm: 'DELETE' }))
  }

  return (
    <section>
      <h2>Data</h2>
      <p className="mb-2 text-sm opacity-60">Everything lives in the data folder on this server.</p>
      <button onClick={() => run(api('/backups', 'POST').then((r) => alert(`Saved ${r.file}`)))}>Back up now</button>{' '}
      <a className="underline" href="/api/v1/export">Download database</a>{' '}
      <button className="text-red-600" onClick={wipe}>Delete archive</button>
      <h2>Activity log</h2>
      <ul className="text-xs">
        {data?.entries.map((e: any, i: number) => <li key={i}>{when(e.at)} · {e.actor} · {e.action} {e.target} {e.result !== 'ok' && `(${e.result})`}</li>)}
      </ul>
    </section>
  )
}

export const Settings = () => (
  <>
    <Connection />
    <Sending />
    <Tokens />
    <Webhooks />
    <Import />
    <Data />
  </>
)
