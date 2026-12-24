import { type FormEvent, useEffect, useState } from 'react'
import { api } from './api.ts'
import { Chats } from './Chats.tsx'
import { Dashboard } from './Dashboard.tsx'
import { Search } from './Search.tsx'
import { Settings } from './Settings.tsx'

const pages = ['dashboard', 'chats', 'search', 'settings'] as const

export interface Target { conversationId: number, messageId?: number }

function Login({ done }: { done: () => void }) {
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    try {
      await api('/login', 'POST', { password })
      done()
    } catch (e) {
      setError((e as Error).message)
    }
  }

  return (
    <form onSubmit={submit} className="mx-auto mt-24 flex max-w-xs flex-col gap-3 p-4">
      <h1 className="text-2xl font-bold">messages</h1>
      <input type="password" autoFocus placeholder="Admin password" value={password} onChange={(e) => setPassword(e.target.value)} />
      <button>Sign in</button>
      <p className="text-red-600">{error}</p>
    </form>
  )
}

export function App() {
  const [signedIn, setSignedIn] = useState<boolean>()
  const [page, setPage] = useState<(typeof pages)[number]>('dashboard')
  const [target, setTarget] = useState<Target>()

  useEffect(() => {
    const out = () => setSignedIn(false)
    window.addEventListener('signed-out', out)
    api('/status').then(() => setSignedIn(true)).catch(out)
    return () => window.removeEventListener('signed-out', out)
  }, [])

  if (signedIn === undefined) return null
  if (!signedIn) return <Login done={() => setSignedIn(true)} />

  const open = (next: Target) => {
    setTarget(next)
    setPage('chats')
  }

  return (
    <div className="mx-auto max-w-5xl p-4">
      <nav className="mb-4 flex flex-wrap items-center gap-2">
        <strong className="mr-2">messages</strong>
        {pages.map((name) => (
          <button key={name} onClick={() => setPage(name)} className={`capitalize ${page === name ? 'font-semibold underline' : ''}`}>{name}</button>
        ))}
        <button className="ml-auto" onClick={() => api('/logout', 'POST').then(() => setSignedIn(false))}>Sign out</button>
      </nav>
      {page === 'dashboard' && <Dashboard open={open} />}
      {page === 'chats' && <Chats target={target} select={setTarget} />}
      {page === 'search' && <Search open={open} />}
      {page === 'settings' && <Settings />}
    </div>
  )
}
