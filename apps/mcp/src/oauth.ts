import { createHash, randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { audit, createToken, hashSecret, newSecret, one, run, safeEqual, tx, type Db, type Scope } from '@messages/core'

const HOUR = 3_600_000
const CODE_TTL = 5 * 60_000
const REFRESH_IDLE = 90 * 24 * HOUR

export class OAuthError extends Error {
  code: string
  status: number
  constructor(code: string, message: string, status = 400) {
    super(message)
    this.code = code
    this.status = status
  }
}

const redirectAllowed = (value: string) => {
  const url = new URL(value)
  return !url.hash && (url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)))
}

const registration = z.object({
  client_name: z.string().max(100).optional(),
  redirect_uris: z.array(z.url().refine(redirectAllowed, 'must be https or localhost')).min(1).max(5)
})

const authorization = z.object({
  response_type: z.literal('code'),
  client_id: z.string(),
  redirect_uri: z.string(),
  code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43,128}$/),
  code_challenge_method: z.literal('S256'),
  state: z.string().max(1000).optional()
})

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

export function createOAuth(db: Db, password: string) {
  const failures: number[] = []

  const register = (input: unknown) => {
    const { client_name = 'Unnamed client', redirect_uris } = registration.parse(input)
    // Anyone can reach this endpoint, so keep the table bounded
    run(db, `DELETE FROM oauth_clients WHERE id NOT IN (SELECT client_id FROM oauth_grants)
      AND id NOT IN (SELECT id FROM oauth_clients ORDER BY created_at DESC LIMIT 50)`)
    const id = randomBytes(16).toString('hex')
    run(db, 'INSERT INTO oauth_clients (id, name, redirect_uris, created_at) VALUES (?, ?, ?, ?)', id, client_name, JSON.stringify(redirect_uris), Date.now())
    return { client_id: id, client_name, redirect_uris, token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }
  }

  const checkRequest = (input: unknown) => {
    const request = authorization.parse(input)
    const client = one<{ name: string, redirect_uris: string }>(db, 'SELECT name, redirect_uris FROM oauth_clients WHERE id = ?', request.client_id)
    // Never redirect anywhere that wasn't registered exactly
    if (!client || !JSON.parse(client.redirect_uris).includes(request.redirect_uri)) throw new OAuthError('invalid_request', 'unknown client or redirect address')
    return { request, client }
  }

  const consentPage = (input: unknown, error = '') => {
    const { request, client } = checkRequest(input)
    const hidden = Object.entries(request).map(([k, v]) => `<input type="hidden" name="${k}" value="${escapeHtml(String(v))}">`).join('')
    return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Connect to messages</title>
<body style="font-family:system-ui;max-width:26rem;margin:3rem auto;padding:0 1rem">
<h1>Connect to your messages?</h1>
<p><b>${escapeHtml(client.name)}</b> (unverified name) wants to read your WhatsApp archive. You'll be sent back to <b>${escapeHtml(new URL(request.redirect_uri).host)}</b>.</p>
<p>Anything it reads leaves your NAS and goes to that service.</p>
<form method="post" action="/authorize">${hidden}
<p><label><input type="checkbox" name="draft" value="yes"> Also let it draft messages (you still confirm each one)</label></p>
<p><label>Admin password<br><input type="password" name="password" required style="width:100%"></label></p>
<p style="color:#b00">${escapeHtml(error)}</p>
<button name="decision" value="connect">Connect</button> <button name="decision" value="deny" formnovalidate>Deny</button>
</form>`
  }

  // Returns where to send the browser
  const decide = (form: Record<string, string>) => {
    const { request, client } = checkRequest(form)
    const target = new URL(request.redirect_uri)
    if (request.state) target.searchParams.set('state', request.state)

    if (form.decision !== 'connect') {
      target.searchParams.set('error', 'access_denied')
      return target.href
    }
    const now = Date.now()
    while (failures[0] < now - 60_000) failures.shift()
    if (failures.length >= 5) throw new OAuthError('slow_down', 'too many attempts, wait a minute', 429)
    if (!safeEqual(form.password ?? '', password)) {
      failures.push(now)
      audit(db, client.name, 'agent.connect', '', 'denied')
      throw new OAuthError('access_denied', 'wrong password', 401)
    }

    const code = newSecret('mc')
    const granted: Scope[] = form.draft === 'yes' ? ['read', 'send:draft'] : ['read']
    run(db, 'INSERT INTO oauth_codes (hash, client_id, redirect_uri, challenge, scopes, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
      hashSecret(code), request.client_id, request.redirect_uri, request.code_challenge, granted.join(' '), now + CODE_TTL)
    target.searchParams.set('code', code)
    return target.href
  }

  // '.' never appears in the id or the base64url secret, so this can't split wrongly
  const issue = (grantId: string, name: string, granted: string) => {
    const secret = randomBytes(32).toString('base64url')
    run(db, 'UPDATE oauth_grants SET refresh_hash = ?, used_at = ? WHERE id = ?', hashSecret(secret), Date.now(), grantId)
    run(db, 'DELETE FROM tokens WHERE grant_id = ?', grantId)
    const access = createToken(db, `agent: ${name}`, granted.split(' ') as Scope[], { grantId, expiresAt: Date.now() + HOUR })
    return { access_token: access, token_type: 'Bearer', expires_in: HOUR / 1000, refresh_token: `mr_${grantId}.${secret}`, scope: granted }
  }

  const exchange = (form: Record<string, string>) => {
    // Errors are thrown after the transaction so that revocations stick
    const result = tx(db, () => {
      if (form.grant_type === 'authorization_code') {
        const code = one<any>(db, 'SELECT * FROM oauth_codes WHERE hash = ?', hashSecret(form.code ?? ''))
        if (!code) return null
        if (code.grant_id) {
          // A code used twice means it leaked
          run(db, 'DELETE FROM oauth_grants WHERE id = ?', code.grant_id)
          return null
        }
        const challenge = createHash('sha256').update(form.code_verifier ?? '').digest('base64url')
        if (code.expires_at < Date.now() || code.client_id !== form.client_id || code.redirect_uri !== form.redirect_uri || challenge !== code.challenge) return null

        const { name } = one<{ name: string }>(db, 'SELECT name FROM oauth_clients WHERE id = ?', code.client_id)!
        const grantId = randomBytes(12).toString('hex')
        run(db, 'INSERT INTO oauth_grants (id, client_id, client_name, scopes, refresh_hash, created_at, used_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
          grantId, code.client_id, name, code.scopes, '', Date.now(), Date.now())
        run(db, 'UPDATE oauth_codes SET grant_id = ? WHERE hash = ?', grantId, code.hash)
        audit(db, name, 'agent.connect', grantId)
        return issue(grantId, name, code.scopes)
      }

      if (form.grant_type === 'refresh_token') {
        const [grantId, secret] = (form.refresh_token ?? '').replace(/^mr_/, '').split('.')
        const grant = one<any>(db, 'SELECT * FROM oauth_grants WHERE id = ?', grantId ?? '')
        if (!grant || grant.client_id !== form.client_id) return null
        // An old refresh token or a stale connection signs the client out
        if (hashSecret(secret ?? '') !== grant.refresh_hash || grant.used_at < Date.now() - REFRESH_IDLE) {
          run(db, 'DELETE FROM oauth_grants WHERE id = ?', grant.id)
          return null
        }
        return issue(grant.id, grant.client_name, grant.scopes)
      }
      return null
    })
    if (!result) throw new OAuthError('invalid_grant', 'grant is invalid or expired')
    return result
  }

  const revoke = (token: string) => {
    const grantId = token.startsWith('mr_')
      ? token.slice(3).split('.')[0]
      : one<{ grant_id: string }>(db, 'SELECT grant_id FROM tokens WHERE hash = ?', hashSecret(token))?.grant_id
    if (grantId) run(db, 'DELETE FROM oauth_grants WHERE id = ?', grantId)
  }

  return { register, consentPage, decide, exchange, revoke }
}

export const readForm = async (request: IncomingMessage) => {
  let body = ''
  for await (const chunk of request) {
    body += chunk
    if (body.length > 20_000) throw new OAuthError('invalid_request', 'request too large', 413)
  }
  return body
}

export const reply = (response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers })
  response.end(JSON.stringify(body))
}
