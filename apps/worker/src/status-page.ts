import { createServer } from 'node:http'
import QRCode from 'qrcode'

export interface PageState {
  status: string
  detail: string
  qr: string | null
  live: number
  history: { chats: number, contacts: number, messages: number, progress: number | null }
}

// Loopback only. Binding the port also stops a second worker from starting.
export function startStatusPage(port: number, state: PageState) {
  const server = createServer(async (request, response) => {
    // Blocks DNS rebinding from a web page in your browser
    if (request.headers.host !== `127.0.0.1:${port}`) return void response.writeHead(403).end()

    const qr = state.status === 'pairing' && state.qr ? await QRCode.toDataURL(state.qr, { width: 320 }) : null
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    response.end(`<!doctype html>
<meta http-equiv="refresh" content="3">
<title>messages: ${state.status}</title>
<body style="font-family:system-ui;text-align:center;padding:3rem">
<h1>${state.status}</h1>
${qr ? `<p>On your phone: WhatsApp, Settings, Linked devices, Link a device</p><img src="${qr}" alt="pairing QR">` : ''}
<p>${state.detail}</p>
<p>Live messages this run: ${state.live}</p>
<p>History received: ${state.history.messages} messages, ${state.history.chats} chats, ${state.history.contacts} contacts</p>`)
  })

  return new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve())
  })
}
