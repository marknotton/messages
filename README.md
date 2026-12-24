# messages

Private, self-hosted WhatsApp archive: keeps a local copy of your messages, makes them searchable, and lets you (and AI assistants you approve) read them and draft replies. Plan and reasoning: [docs/discovery.md](docs/discovery.md).

## Run it locally

```bash
npm ci
npm run build
npm start          # worker + API + web UI
```

Open <http://127.0.0.1:8787>. The password is generated into `secrets/admin_password`. Pair under **Settings** (already paired from stage 1? It carries on, and imports what stage 1 collected).

## Guides

- [NAS deployment, backups, remote access](docs/deploy.md)
- [Claude and ChatGPT](docs/ai.md)
- [Home Assistant](docs/home-assistant.md)

API reference: `/api/v1/openapi.json` (signed in, or with a bearer token).

## Layout

| Path | What |
|---|---|
| `packages/core` | database, search, import, send rules |
| `packages/provider-whatsapp` | the only code that knows about Baileys |
| `apps/worker` | holds the WhatsApp session, listens on nothing |
| `apps/api` | REST API, webhooks, serves the web UI |
| `apps/web` | React UI |
| `apps/mcp` | MCP server (stdio, and HTTP with OAuth) |

## Where data lives

| Path | What | Encrypted |
|---|---|---|
| `data/auth/` | WhatsApp session | yes, with `secrets/auth_key` |
| `data/db/messages.db` | messages, contacts, settings | **no**, protect it with disk permissions |
| `data/media/` | attachments received while running | no |
| `backups/` | nightly database backups (media not included) | yes, with `secrets/backup_passphrase` |

## Sending

Off unless `SENDING_ENABLED=true`. Test mode (on by default) only allows your "Message yourself" chat. Outside test mode a chat must be on the allowlist. Every message is drafted, then confirmed. Agents can only draft.

## Not built

Pairing by code, on-demand older history, downloading media from history, `.zip` exports, MQTT, Teamwork lookups, adapters for Beeper or SMS.

## Checks

`npm test` and `npm run typecheck`. Neither needs WhatsApp.
