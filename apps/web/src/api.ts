import { useCallback, useEffect, useState } from 'react'

export class Unauthorised extends Error {}

export async function api<T = any>(path: string, method = 'GET', body?: unknown, type = 'application/json'): Promise<T> {
  const response = await fetch(`/api/v1${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': type },
    body: body === undefined ? undefined : type === 'application/json' ? JSON.stringify(body) : body as string
  })
  if (response.status === 401 && path !== '/login') {
    window.dispatchEvent(new Event('signed-out'))
    throw new Unauthorised('signed out')
  }
  const data = await response.json()
  if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`)
  return data
}

// Loads a path, optionally again every few seconds
export function useApi<T = any>(path: string | null, every = 0) {
  const [data, setData] = useState<T>()
  const [error, setError] = useState('')

  const reload = useCallback(() => {
    if (!path) return
    api<T>(path).then((next) => { setData(next); setError('') }).catch((e) => setError(e.message))
  }, [path])

  useEffect(() => {
    setData(undefined)
    reload()
    if (!every) return
    const timer = setInterval(reload, every)
    return () => clearInterval(timer)
  }, [reload, every])

  return { data, error, reload }
}

export const when = (at?: number | null) => at ? new Date(at).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' }) : 'never'
