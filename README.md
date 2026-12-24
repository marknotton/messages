# messages

Private, self-hosted WhatsApp archive. See [docs/discovery.md](docs/discovery.md) for the plan.

**Current stage: 1, connection spike.** It pairs, stays connected, and logs message metadata. It cannot send.

## Run

```bash
npm ci
npm start
```

Open <http://127.0.0.1:8788> and scan the QR from WhatsApp, Settings, Linked devices.

| Command | Does |
|---|---|
| `npm start` | connect (pairs on first run) |
| `npm start -- --logout` | unlink from WhatsApp and delete the session (stop the worker first) |
| `npm start -- --reset` | delete the local session only |
| `npm test` / `npm run typecheck` | checks, no WhatsApp needed |

## Where data lives

| Path | What |
|---|---|
| `data/auth/auth.db` | WhatsApp session, values AES-256-GCM encrypted |
| `data/spool/events.jsonl.enc` | raw incoming and history events, encrypted, imported in stage 2 |
| `secrets/auth_key` | the key for both. Lose it and you re-pair |

All three are gitignored.
