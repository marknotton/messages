import { createServer } from 'node:http'
import { createMcpHandler } from '@modelcontextprotocol/server'
import { toNodeHandler } from '@modelcontextprotocol/node'
import { z } from 'zod'
import { audit, verifyToken, type Db } from '@messages/core'
import { createOAuth, OAuthError, readForm, reply } from './oauth.ts'
import { apiClient, buildServer } from './tools.ts'

export interface GatewayOptions {
  db: Db
  apiUrl: string
  publicUrl: string // the https address the outside world uses
  password: string
  origins?: string[]
}

// The only part meant to be reachable from the internet: OAuth and MCP, nothing else
export function createGateway({ db, apiUrl, publicUrl, password, origins }: GatewayOptions) {
  const base = publicUrl.replace(/\/$/, '')
  const allowed = new Set(origins ?? ['https://claude.ai', 'https://claude.com', 'https://chatgpt.com', base])
  const oauth = createOAuth(db, password)
  const calls = new Map<number, number[]>()

  const mcp = toNodeHandler(createMcpHandler((context) => {
    const { token, scopes, clientId } = context.authInfo!
    return buildServer(apiClient(apiUrl, token), scopes.includes('send:draft'), (tool) => audit(db, clientId, `tool.${tool}`))
  }))

  const metadata = {
    issuer: base,
    authorization_endpoint: `${base}/authorize`,
    token_endpoint: `${base}/token`,
    registration_endpoint: `${base}/register`,
    revocation_endpoint: `${base}/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: ['read', 'send:draft']
  }

  const html = (response: import('node:http').ServerResponse, status: number, page: string) => {
    response.writeHead(status, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      'referrer-policy': 'no-referrer'
    })
    response.end(page)
  }

  return createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', base)
    const route = `${request.method} ${url.pathname}`
    let form: Record<string, string> = {}
    try {
      if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) {
        return reply(response, 200, { resource: `${base}/mcp`, authorization_servers: [base], scopes_supported: metadata.scopes_supported })
      }
      if (url.pathname === '/.well-known/oauth-authorization-server' || url.pathname === '/.well-known/openid-configuration') {
        return reply(response, 200, metadata)
      }
      if (route === 'POST /register') return reply(response, 201, oauth.register(JSON.parse(await readForm(request))))
      if (route === 'GET /authorize') return html(response, 200, oauth.consentPage(Object.fromEntries(url.searchParams)))
      if (route === 'POST /authorize') {
        form = Object.fromEntries(new URLSearchParams(await readForm(request)))
        response.writeHead(302, { location: oauth.decide(form), 'cache-control': 'no-store' })
        return response.end()
      }
      if (route === 'POST /token') return reply(response, 200, oauth.exchange(Object.fromEntries(new URLSearchParams(await readForm(request)))))
      if (route === 'POST /revoke') {
        oauth.revoke(new URLSearchParams(await readForm(request)).get('token') ?? '')
        return reply(response, 200, {})
      }

      if (url.pathname !== '/mcp') return reply(response, 404, { error: 'not_found' })

      const origin = request.headers.origin
      if (origin && !allowed.has(origin)) return reply(response, 403, { error: 'origin not allowed' })

      const token = request.headers.authorization?.match(/^Bearer (.+)$/i)?.[1]
      const user = token ? verifyToken(db, token) : null
      if (!token || !user) {
        return reply(response, 401, { error: 'invalid_token' }, { 'www-authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` })
      }
      const recent = (calls.get(user.id) ?? []).filter((at) => at > Date.now() - 60_000)
      if (recent.length >= 120) return reply(response, 429, { error: 'rate_limited' })
      calls.set(user.id, [...recent, Date.now()])

      // Agents never get confirm or admin, even with a hand-made token
      const scopes = user.scopes.includes('send:draft') ? ['read', 'send:draft'] : ['read']
      Object.assign(request, { auth: { token, scopes, clientId: user.name } })
      await mcp(request, response)
    } catch (error) {
      if (response.headersSent) return response.end()
      if (error instanceof OAuthError) {
        // A mistyped password should show the form again, not raw JSON
        if (route === 'POST /authorize' && error.code !== 'invalid_request') return html(response, error.status, oauth.consentPage(form, error.message))
        return reply(response, error.status, { error: error.code, error_description: error.message })
      }
      if (error instanceof z.ZodError || error instanceof SyntaxError) return reply(response, 400, { error: 'invalid_request' })
      console.error((error as Error).message)
      reply(response, 500, { error: 'server_error' })
    }
  })
}
