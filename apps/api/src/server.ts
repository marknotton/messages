import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import { createServer, type IncomingMessage } from 'node:http'
import { extname, join, resolve, sep } from 'node:path'
import { z } from 'zod'
import { audit, createToken, hasScope, NotFound, run, safeEqual, SendError, verifyToken, type Db, type Scope } from '@messages/core'
import { createDispatcher } from './events.ts'
import { HttpError, readBody, send } from './http.ts'
import { respond, routes } from './routes.ts'

export interface ServerOptions {
  db: Db
  dataDir: string
  webDir: string
  backupDir: string
  backupPassphrase?: string
  password: string
}

const SESSION_DAYS = 30
const mime: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' }

const cookie = (request: IncomingMessage, name: string) =>
  request.headers.cookie?.split(';').map((c) => c.trim().split('=')).find(([key]) => key === name)?.[1]

export function openApi() {
  const paths: Record<string, any> = {}
  for (const route of routes) {
    const path = `/api/v1${route.path.replace(/:(\w+)/g, '{$1}')}`
    const schema = (value: z.ZodType) => z.toJSONSchema(value, { io: 'input', unrepresentable: 'any' })
    const query: any = route.query ? schema(route.query) : { properties: {} }
    paths[path] ??= {}
    paths[path][route.method.toLowerCase()] = {
      summary: `${route.summary} (scope: ${route.scope})`,
      parameters: [
        ...[...route.path.matchAll(/:(\w+)/g)].map(([, name]) => ({ name, in: 'path', required: true, schema: { type: 'string' } })),
        ...Object.entries(query.properties ?? {}).map(([name, value]) => ({ name, in: 'query', required: query.required?.includes(name) ?? false, schema: value }))
      ],
      requestBody: route.body ? { content: { 'application/json': { schema: schema(route.body) } } }
        : route.text ? { content: { 'text/plain': { schema: { type: 'string' } } } } : undefined,
      responses: { 200: { description: 'OK' } }
    }
  }
  return {
    openapi: '3.1.0',
    info: { title: 'messages', version: '0.1.0' },
    components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } },
    security: [{ bearer: [] }],
    paths
  }
}

export function createApi(options: ServerOptions) {
  const { db } = options
  const dispatcher = createDispatcher(db)
  const webRoot = resolve(options.webDir)
  const logins: number[] = []

  const authenticate = (request: IncomingMessage) => {
    const bearer = request.headers.authorization?.match(/^Bearer (.+)$/i)?.[1]
    if (bearer) return verifyToken(db, bearer)
    const session = cookie(request, 'session')
    if (!session) return null
    // Cookies are only honoured for requests from our own pages
    const origin = request.headers.origin
    if (origin && new URL(origin).host !== request.headers.host) return null
    return verifyToken(db, session)
  }

  const serveWeb = (path: string, response: import('node:http').ServerResponse) => {
    let file = resolve(join(webRoot, path))
    if (!file.startsWith(webRoot + sep) || !existsSync(file) || statSync(file).isDirectory()) file = join(webRoot, 'index.html')
    if (!existsSync(file)) return send(response, 404, { error: 'web UI not built, run npm run build' })
    response.writeHead(200, {
      'content-type': mime[extname(file)] ?? 'application/octet-stream',
      'content-security-policy': "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'",
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer'
    })
    createReadStream(file).pipe(response)
  }

  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? '/', 'http://local')
      if (url.pathname === '/healthz') return send(response, 200, { ok: true })
      if (!url.pathname.startsWith('/api/')) return serveWeb(url.pathname, response)

      if (url.pathname === '/api/v1/login' && request.method === 'POST') {
        const now = Date.now()
        while (logins[0] < now - 60_000) logins.shift()
        if (logins.length >= 10) throw new HttpError(429, 'too many attempts, wait a minute')
        const { password } = z.object({ password: z.string() }).parse(JSON.parse(await readBody(request)))
        if (!safeEqual(password, options.password)) {
          logins.push(now)
          audit(db, 'unknown', 'login', '', 'denied')
          throw new HttpError(401, 'wrong password')
        }
        run(db, 'DELETE FROM tokens WHERE expires_at < ?', now)
        const token = createToken(db, 'web', ['admin'], { expiresAt: now + SESSION_DAYS * 86_400_000 })
        const secure = process.env.COOKIE_SECURE === 'true' ? '; Secure' : ''
        return send(response, 200, { ok: true }, { 'set-cookie': `session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_DAYS * 86_400}${secure}` })
      }

      const user = authenticate(request)
      if (!user) throw new HttpError(401, 'authentication required')
      const path = url.pathname.replace(/^\/api\/v1/, '')
      const need = (scope: Scope) => {
        if (!hasScope(user.scopes, scope)) throw new HttpError(403, `needs scope ${scope}`)
      }

      if (path === '/logout' && request.method === 'POST') {
        run(db, "DELETE FROM tokens WHERE id = ? AND name = 'web'", user.id)
        return send(response, 200, { ok: true }, { 'set-cookie': 'session=; Path=/; Max-Age=0' })
      }
      if (path === '/openapi.json') return send(response, 200, openApi())
      if (path === '/events') {
        need('events')
        return dispatcher.stream(response)
      }

      for (const route of routes) {
        if (route.method !== request.method) continue
        const pattern = new RegExp(`^${route.path.replace(/:(\w+)/g, '(?<$1>[^/]+)')}$`)
        const found = pattern.exec(path)
        if (!found) continue
        need(route.scope)

        let body: unknown
        if (route.body) body = route.body.parse(JSON.parse(await readBody(request) || '{}'))
        if (route.text) {
          if (!request.headers['content-type']?.startsWith('text/plain')) throw new HttpError(415, 'send the file as text/plain')
          body = await readBody(request, route.text)
        }
        const query = route.query ? route.query.parse(Object.fromEntries(url.searchParams)) : {}
        const result = await route.handler({
          db, dataDir: options.dataDir, backupDir: options.backupDir, backupPassphrase: options.backupPassphrase,
          actor: user.name, params: { ...found.groups }, query, body, request, response
        })
        return respond(response, result)
      }
      throw new HttpError(404, 'not found')
    } catch (error) {
      if (response.headersSent) return response.end()
      if (error instanceof z.ZodError) return send(response, 400, { error: z.prettifyError(error) })
      if (error instanceof SyntaxError) return send(response, 400, { error: 'invalid JSON' })
      if (error instanceof NotFound) return send(response, 404, { error: error.message })
      if (error instanceof HttpError || error instanceof SendError) return send(response, error.status, { error: error.message })
      console.error((error as Error).message)
      send(response, 500, { error: 'internal error' })
    }
  })

  const timer = setInterval(() => dispatcher.tick().catch((error) => console.error(error.message)), 2000)
  server.on('close', () => clearInterval(timer))
  return { server, dispatcher }
}
