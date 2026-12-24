import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { createArchive, openDb } from '@messages/core'
import { createApi } from '../../api/src/server.ts'
import { createGateway } from './gateway.ts'

const listen = async (server: Server) => {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

test('an agent signs in over OAuth, searches, and can only draft when allowed', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-'))
  const db = openDb(join(dir, 'messages.db'))
  const archive = createArchive(db)
  archive.apply([{ kind: 'message', live: false, message: { id: 'a', chatId: '441111111111@s.whatsapp.net', senderId: '441111111111@s.whatsapp.net', senderName: 'Sam', fromMe: false, type: 'text', body: 'school meeting at six', sentAt: Date.now() } }])

  const password = 'correct-horse-battery'
  const { server: api } = createApi({ db, dataDir: dir, webDir: dir, backupDir: dir, password })
  const apiUrl = await listen(api)
  const probe = createGateway({ db, apiUrl, publicUrl: 'https://messages.example', password })
  const base = await listen(probe)
  t.after(() => { api.close(); probe.close() })

  const unauthorised = await fetch(`${base}/mcp`, { method: 'POST' })
  assert.equal(unauthorised.status, 401)
  assert.match(unauthorised.headers.get('www-authenticate')!, /resource_metadata="https:\/\/messages\.example\/\.well-known/)

  const redirect = 'https://claude.ai/api/mcp/auth_callback'
  const client = await (await fetch(`${base}/register`, { method: 'POST', body: JSON.stringify({ client_name: '<Claude>', redirect_uris: [redirect] }) })).json() as any
  const verifier = randomBytes(32).toString('base64url')
  const request = {
    response_type: 'code', client_id: client.client_id, redirect_uri: redirect, state: 'xyz',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256'
  }
  const page = await (await fetch(`${base}/authorize?${new URLSearchParams(request)}`)).text()
  assert.ok(page.includes('&#60;Claude&#62;') && !page.includes('<Claude>'))
  assert.equal((await fetch(`${base}/authorize?${new URLSearchParams({ ...request, redirect_uri: 'https://evil.example/' })}`)).status, 400)

  const authorise = (extra: Record<string, string>) => fetch(`${base}/authorize`, {
    method: 'POST', redirect: 'manual', body: new URLSearchParams({ ...request, decision: 'connect', password, ...extra })
  })
  assert.equal((await authorise({ password: 'wrong' })).status, 401)
  const code = new URL((await authorise({})).headers.get('location')!).searchParams.get('code')!

  const token = async (body: Record<string, string>) => {
    const response = await fetch(`${base}/token`, { method: 'POST', body: new URLSearchParams({ client_id: client.client_id, ...body }) })
    return { status: response.status, body: await response.json() as any }
  }
  let tokens = (await token({ grant_type: 'authorization_code', code, redirect_uri: redirect, code_verifier: verifier })).body
  const firstRefresh = tokens.refresh_token
  for (let i = 0; i < 50; i++) tokens = (await token({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token })).body
  assert.ok(tokens.access_token)

  const mcp = new Client({ name: 'test', version: '1' })
  await mcp.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${tokens.access_token}` } } }))
  const names = (await mcp.listTools()).tools.map((tool) => tool.name)
  assert.ok(names.includes('search_messages') && !names.includes('draft_message'))
  const found = await mcp.callTool({ name: 'search', arguments: { query: 'school' } })
  assert.match((found.content as any)[0].text, /school meeting/)
  await mcp.close()

  // replaying an old refresh token signs the whole connection out
  assert.equal((await token({ grant_type: 'refresh_token', refresh_token: firstRefresh })).status, 400)
  assert.equal((await fetch(`${base}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${tokens.access_token}` } })).status, 401)
})
