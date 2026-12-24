import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import { apiClient, buildServer } from './tools.ts'

// For Claude Desktop / Claude Code: talks to the API over your LAN or VPN
const url = process.env.MESSAGES_URL ?? 'http://127.0.0.1:8787'
const token = process.env.MESSAGES_TOKEN
if (!token) throw new Error('set MESSAGES_TOKEN to a token from Settings')

const canDraft = process.env.MESSAGES_ALLOW_DRAFTS === 'true'
await buildServer(apiClient(url, token), canDraft).connect(new StdioServerTransport())
