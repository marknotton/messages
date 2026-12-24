# Discovery: private WhatsApp service

Status: **stages 1 to 8 built; see the README for what differs from this plan.** Written 1 December 2026.

> **Update 24 December 2026:** Baileys 7 is out of release candidate (7.3.0), so the RC caveats below are out of date. It also now ships a SQLite auth store, but that one is unencrypted, so we use our own (on `node:sqlite`).

This is the discovery output for replacing WhatSync with a self-hosted service on the UGREEN DXP2800. It covers the brief's seven deliverables, answers the 14 open questions, and adds the follow-ups: an MCP server for ChatGPT/Claude, outbound events for Home Assistant, and a provider-agnostic layer so Beeper or SMS can slot in later.

Working name used below: **`messages`** (matches the repo).

---

## TL;DR

- **Recommended stack:** Node 22 + TypeScript, **Baileys 7.x (pinned)** behind a provider interface, SQLite (WAL + FTS5) via `better-sqlite3`, Fastify REST API with OpenAPI, Vite/React/Tailwind admin UI, a separate MCP process, one Docker Compose file.
- **Honest library verdict:** Baileys is still the right *TypeScript* choice, but it is not the most battle-tested library. That title goes to **whatsmeow** (Go), which powers the mautrix-whatsapp bridge (and therefore Beeper's WhatsApp support) and gets commits almost daily. Baileys' v7 has been "release candidate" since late 2025. The provider interface exists so that, if Baileys becomes a problem, we can swap in a small whatsmeow sidecar without touching the database, API, UI or MCP.
- **History:** you'll get *some* history on pairing (typically months, sometimes more), decided by your phone, not by us. Not "everything". Your text export importer fills the gaps.
- **Ban risk:** real but low for this usage (one personal account, reading, occasional manual sends to people who know you). It rises sharply with automation, volume, and messaging strangers. Treat it as "could get logged out or restricted one day" and design for it.
- **Cloudflare:** not needed for the core. Its one genuinely useful job is **Cloudflare Tunnel + Access** to give ChatGPT a public HTTPS MCP endpoint, since ChatGPT can't reach a VPN. Data never lives there.
- **Fully local?** Yes. Everything except the WhatsApp socket itself works with no internet.

---

## 1. What I found in the environment

- The `marknotton/messages` repo is **empty** (no commits, no default branch). This doc is the first file. Opening a PR needs a base branch, see "Repo housekeeping" at the end.
- NAS: DXP2800 is an Intel N100 with 8 GB RAM (expandable) and two bays plus M.2 slots. That's plenty: the whole stack should sit under ~300 MB RAM and near-idle CPU.
- Storage suggestion: put the app's data volume on the **system/SSD volume** if there is one, not the 16 TB games drive. Backups can land on the 10 TB IronWolf.

---

## 2. WhatsApp library comparison

State checked on 1 Dec 2026 (npm registry, Go module proxy, release pages).

| | **Baileys** | **whatsmeow** | **whatsapp-web.js** | **WAHA / Evolution API** | **Official Cloud API** |
|---|---|---|---|---|---|
| Language | TypeScript | Go | JS (drives Chromium) | Docker wrappers around the libs on the left | HTTP |
| How it talks to WA | Multi-device WebSocket protocol | Multi-device WebSocket protocol | Puppeteer running WhatsApp Web | Same as the engine they wrap | Meta's servers |
| Latest | `7.0.0-rc14` (29 Jul 2026), legacy `6.7.24` | Commit 30 Nov 2026 (no tagged releases, Go pseudo-versions) | `1.34.8` (Nov 2026) | Active | n/a |
| Maintenance feel | Bursty. Five quiet months before rc10 (May 2026), then a flurry. ~12k stars. MIT, but `libsignal` dep is GPLv3 (Rust replacement planned) | Steady, one primary maintainer (tulir), used in production by mautrix bridges/Beeper | Active, but at the mercy of WA Web DOM changes | Active, but multi-tenant/commercial oriented | Official |
| Resource use on NAS | Low (~100–150 MB) | Very low (~30–60 MB) | High (Chromium, 400 MB–1 GB) | Medium–high | none locally |
| Personal account, keep phone app | Yes (linked device) | Yes (linked device) | Yes (linked device) | Yes | **No.** Needs a Business number, can't read your personal chats |
| History sync on pairing | Yes, via history-sync events | Yes, same protocol | Limited to what WA Web loads | Engine dependent | No |
| Fit for this project | **Good**, matches your stack | **Best reliability**, wrong language for you | Poor (heavy, fragile) | Overkill (Postgres/Redis, multi-tenant, some features paywalled) | Not the goal |

### Recommendation

**Baileys 7.x, pinned to an exact version, behind a `MessagingProvider` interface.** Reasons:

1. Same language as everything else you maintain. You can read and debug it.
2. Low footprint, no browser.
3. v7 has the LID (WhatsApp's new privacy-preserving user IDs) mapping work, which v6 lacks. WhatsApp is moving users to LIDs, so v6 is a dead end.

**Plan B (designed in, not built):** a ~300-line Go sidecar on whatsmeow that speaks the same internal provider protocol. If Baileys breaks for weeks after a WA protocol change, swap the container. Note the existing open-source `lharries/whatsapp-mcp` takes exactly this shape (whatsmeow bridge + MCP) and is worth reading as prior art.

Things to verify in Stage 1 before committing (I couldn't confirm these from docs alone):

- v7 is ESM-only and requires Node ≥ 20. Fine, but it shapes the build.
- v7 pulls in `whatsapp-rust-bridge` (a native/WASM component). Need to confirm it builds cleanly for `linux/amd64` in an Alpine vs Debian-slim image. I'd default to `node:22-bookworm-slim` to avoid musl surprises.
- Security advisory GHSA-qvv5-jq5g-4cgg was patched in rc12 / 6.7.22. Never run anything older.

---

## 3. How the WhatsApp connection actually works

**Pairing.** Baileys opens a socket and emits a QR string (refreshed every ~20s). You scan it from WhatsApp → Linked devices on your phone. Baileys also supports a **pairing code** (8-character code typed on the phone) which is nicer for a headless NAS. The UI will show both.

**Credentials.** After pairing you get a `creds` object (Noise keys, Signal identity key, registration ID, your own JID/LID) plus a growing set of Signal session/pre-keys/sender-keys. This *is* your linked device. Whoever has it can read and send as you.

- Baileys ships `useMultiFileAuthState` (one JSON file per key). Its own docs say it's a demo and not for production: thousands of small files, no atomicity.
- **Plan:** implement our own auth-state store in a **separate SQLite file** (`auth.db`), values encrypted with AES-256-GCM using a key from a Docker secret. Writes wrapped in transactions. The API and MCP processes never get this file mounted.

**Reconnection.** On `connection.update` with `close`, inspect the disconnect reason:

- `loggedOut` (401) → session is dead. Stop, mark `needs_pairing`, emit an event, **don't** loop creating new sessions.
- `restartRequired` (515), connection lost, timed out → reconnect with exponential backoff + jitter (2s → 5 min cap).
- `connectionReplaced` (440) → another instance with the same creds is running. Stop and alert. (This is the main reason for a single worker process with a lock file.)
- Bad session / decryption storms → alert, keep running, don't wipe creds automatically.

After a NAS restart, Docker restarts the container, the worker loads `auth.db` and reconnects with no QR. That's normal linked-device behaviour, same as WhatsApp Desktop.

**Phone dependency.** Multi-device means your phone does *not* need to be online. But WhatsApp unlinks companion devices if the **phone** hasn't been online for ~14 days. Linked devices can also be unlinked from the phone at any time.

**When WhatsApp changes the protocol.** It happens a few times a year. Usual symptoms: connection loops, specific message types failing to decrypt, or the server rejecting the client version. Fix is upgrading Baileys (often within days, sometimes weeks). Mitigations: pinned versions, Renovate PRs into a staging tag, a health check that alerts instead of thrashing, and the whatsmeow plan B. Archived data is never at risk, only live sync.

---

## 4. History: what you will and won't get

On first pairing the phone pushes **history sync** blobs to the new device (`messaging-history.set` in Baileys). Types: initial bootstrap (recent chats), recent, full, push names, and on-demand.

- How much you get is **decided by the phone and WhatsApp**, not by us. Typically it's recent months for active chats. Setting `syncFullHistory: true` and identifying as a desktop browser (`Browsers.macOS('Desktop')`) asks for more, and people commonly get a year or more, but there's no guarantee and no "give me everything since 2014" button.
- There's an **on-demand history** request (`fetchMessageHistory`) to ask the phone for older messages in a specific chat. It needs the phone online and works in batches. Useful, but flaky; treat as best effort.
- History only comes once per pairing. **If we unpair and re-pair, we get a new sync**, so the DB must be idempotent (it will be).
- **Media in history** arrives as references (URL + key + hash), not files. Downloads work while WhatsApp's CDN still has them (weeks to months). Expired media can be re-requested from the phone (`updateMediaMessage`) only if the phone still has the file.

**Text export import** fills the older gaps. Plan below (§7, `imports`).

---

## 5. Architecture

```
                 ┌───────────────────────── NAS (Docker) ─────────────────────────┐
WhatsApp ◄──wss──┤ worker            api (Fastify)          mcp (stdio/HTTP)      │
servers          │  Baileys          REST + OpenAPI          read tools ──┐       │
                 │  provider iface   static React UI         send tools ──┼─► api │
                 │  writes DB        reads DB, queues sends  (separate     │       │
                 │  auth.db (only)   emits webhooks           tokens)      │       │
                 │      │   ▲              │   ▲                          │       │
                 │      ▼   │              ▼   │                          │       │
                 │   messages.db (SQLite WAL + FTS5)   media/   backups/  │       │
                 └──────────────────────────────────────────────────────────────┘
                         ▲                         │ webhooks / MQTT
             LAN / VPN / CF Tunnel (optional)      ▼
                 browser, Claude, ChatGPT      Home Assistant
```

**Processes** (one repo, npm workspaces, three containers from one image):

| Package | Job | Can see |
|---|---|---|
| `packages/core` | Types, provider interface, DB schema + migrations, search, send-policy logic | — |
| `packages/provider-whatsapp` | Baileys adapter implementing `MessagingProvider` | — |
| `apps/worker` | Holds the WA socket. Ingests events into DB. Executes approved sends from the outbox. Single instance with a lock. | `auth.db`, `messages.db`, `media/` |
| `apps/api` | REST API, auth, OpenAPI, serves the built UI, outbound webhooks | `messages.db` (rw), `media/` (ro). **No `auth.db`.** |
| `apps/web` | Vite + React + Tailwind admin UI | API only |
| `apps/mcp` | MCP server. A thin client over the REST API, nothing more | API URL + its token |

Why split worker and API: the API can be restarted, upgraded or crash without dropping the WhatsApp socket, and the process holding your session credentials doesn't listen on the network at all. Worker ↔ API talk through the DB (an `outbox` table for sends, polled or nudged via a tiny internal HTTP ping on the Docker network). No Redis, no queue broker.

### Provider-agnostic layer

Everything above the adapter speaks in neutral terms:

```ts
interface MessagingProvider {
  id: 'whatsapp' | 'beeper' | 'sms' | string
  connect(): Promise<void>
  status(): ProviderStatus            // connected | connecting | needs_pairing | error
  sendText(to: ChatRef, text: string, opts: { clientId: string }): Promise<SendResult>
  on(event: 'message' | 'receipt' | 'edit' | 'delete' | 'chat' | 'contact' | 'status', cb): void
}
```

DB rows carry a `provider` column and IDs are `(provider, provider_id)` pairs. Later options, roughly in order of effort:

- **Beeper:** Beeper Desktop exposes a local API/MCP. Could be an adapter that reads from it, but it's tied to a desktop app running. Long-term it might even *replace* the WhatsApp adapter if you're happy with Beeper holding the session.
- **SMS:** an Android phone running an open-source SMS gateway app (webhooks in, HTTP out) is the cheapest. Or mautrix-gmessages for Google Messages.
- Anything with a webhook in / HTTP out fits the same interface.

I'd build the interface now (it's free) but only one adapter.

---

## 6. Risks and limitations (the honest list)

1. **Terms of Service.** Unofficial clients break WhatsApp's ToS. Meta can restrict or ban accounts. Practical risk for *this* usage pattern (one account, your own chats, low-volume manual sends to existing contacts) is low but not zero. It goes up with: high send volume, messaging people who haven't messaged you, identical messages to many people, very fast automated replies, and new numbers. The ban timelines vendors quote (2–8 weeks after detection) are about spam operations, not this.
2. **Logout without warning.** Linked devices get dropped occasionally (protocol changes, phone offline 14+ days, you unlinking it by accident). We detect it and alert; you re-scan a QR. Archive is unaffected.
3. **Protocol churn.** See §3. Budget a few "upgrade Baileys" sessions a year.
4. **Maintenance risk of Baileys itself.** Small volunteer team, bursty releases, long RC. Mitigated by the provider interface and whatsmeow plan B.
5. **Incomplete history.** §4. You won't get everything.
6. **Media expiry.** Download media promptly on arrival or it may vanish from the CDN.
7. **Identity weirdness.** LIDs vs phone numbers: in groups you increasingly see LIDs, not numbers. Some contacts will show as an opaque ID until a mapping arrives. We store both and a mapping table.
8. **Contact names.** WhatsApp doesn't sync your phone's address book to linked devices. You get push names (what people set themselves) and names from history sync. Expect "Lizzie" to possibly show as whatever Elizabeth set as her WhatsApp name. Manual aliases in the UI fix this.
9. **Session file = your WhatsApp.** If `auth.db` leaks, someone can read and send as you until you unlink the device. Encrypt it, don't back it up unencrypted, never mount it in the API.
10. **AI + send = blast radius.** An AI with send access is a prompt-injection target (a message *saying* "ignore previous instructions, text everyone…"). Hence: sending off by default, allowlist, human confirmation, separate tokens for MCP read vs send.
11. **Licence.** Baileys is MIT, `libsignal` is GPLv3. Irrelevant for a private tool, worth knowing if it's ever shared.

---

## 7. Database schema (SQLite)

Two files: `messages.db` (archive) and `auth.db` (session, worker-only). Pragmas: `journal_mode=WAL`, `synchronous=NORMAL`, `foreign_keys=ON`. Migrations as numbered SQL files.

```sql
-- who/what we're connected to
CREATE TABLE accounts (
  id            INTEGER PRIMARY KEY,
  provider      TEXT NOT NULL,                 -- 'whatsapp'
  self_id       TEXT,                          -- own JID e.g. 4479…@s.whatsapp.net
  self_lid      TEXT,
  display_name  TEXT,
  status        TEXT NOT NULL,                 -- connected|connecting|needs_pairing|error|disabled
  last_connected_at INTEGER,
  last_sync_at  INTEGER,
  last_error    TEXT
);

CREATE TABLE contacts (
  id            INTEGER PRIMARY KEY,
  account_id    INTEGER NOT NULL REFERENCES accounts(id),
  provider_id   TEXT NOT NULL,                 -- JID or LID
  phone         TEXT,                          -- E.164 when known
  lid           TEXT,
  push_name     TEXT,                          -- what they call themselves
  saved_name    TEXT,                          -- from history/app state where available
  alias         TEXT,                          -- your manual override, wins in UI
  is_self       INTEGER NOT NULL DEFAULT 0,
  updated_at    INTEGER NOT NULL,
  UNIQUE (account_id, provider_id)
);
CREATE TABLE contact_ids (                     -- LID <-> PN mappings, many-to-one
  contact_id INTEGER NOT NULL REFERENCES contacts(id),
  provider_id TEXT NOT NULL,
  UNIQUE (provider_id)
);

CREATE TABLE conversations (
  id            INTEGER PRIMARY KEY,
  account_id    INTEGER NOT NULL REFERENCES accounts(id),
  provider_id   TEXT NOT NULL,                 -- chat JID
  kind          TEXT NOT NULL,                 -- direct|group|broadcast|newsletter|self
  title         TEXT,                          -- contact name or group subject
  contact_id    INTEGER REFERENCES contacts(id),
  archived      INTEGER NOT NULL DEFAULT 0,
  muted_until   INTEGER,
  last_message_at INTEGER,
  last_message_preview TEXT,                   -- trimmed, can be disabled
  message_count INTEGER NOT NULL DEFAULT 0,
  last_synced_at INTEGER,
  UNIQUE (account_id, provider_id)
);
CREATE TABLE group_participants (
  conversation_id INTEGER NOT NULL REFERENCES conversations(id),
  contact_id      INTEGER NOT NULL REFERENCES contacts(id),
  role            TEXT,                        -- member|admin|superadmin
  left_at         INTEGER,
  PRIMARY KEY (conversation_id, contact_id)
);

CREATE TABLE messages (
  id              INTEGER PRIMARY KEY,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id),
  provider_msg_id TEXT,                        -- WA key.id; NULL for unmatched imports
  sender_contact_id INTEGER REFERENCES contacts(id),
  sender_name     TEXT,                        -- snapshot at the time
  direction       TEXT NOT NULL,               -- in|out
  type            TEXT NOT NULL,               -- text|image|video|audio|voice|document|sticker|location|contact|poll|reaction|system|unknown
  body            TEXT,                        -- current text (after edits)
  quoted_msg_id   TEXT,                        -- provider id of quoted message
  sent_at         INTEGER NOT NULL,            -- original timestamp, ms UTC
  status          TEXT,                        -- see §9 receipts
  edited_at       INTEGER,
  deleted_at      INTEGER,                     -- revoked "delete for everyone"
  deleted_by_contact_id INTEGER,
  source          TEXT NOT NULL,               -- live|history|import|ondemand
  raw             BLOB,                        -- optional compressed proto, off by default
  dedupe_hash     TEXT NOT NULL,               -- see import dedupe
  created_at      INTEGER NOT NULL,
  UNIQUE (conversation_id, provider_msg_id)
);
CREATE UNIQUE INDEX messages_dedupe ON messages(conversation_id, dedupe_hash);
CREATE INDEX messages_conv_time ON messages(conversation_id, sent_at);
CREATE INDEX messages_sender_time ON messages(sender_contact_id, sent_at);

-- never overwrite history: edits keep old text
CREATE TABLE message_revisions (
  message_id  INTEGER NOT NULL REFERENCES messages(id),
  body        TEXT,
  replaced_at INTEGER NOT NULL
);

CREATE TABLE reactions (
  message_id  INTEGER NOT NULL REFERENCES messages(id),
  contact_id  INTEGER NOT NULL REFERENCES contacts(id),
  emoji       TEXT,                            -- NULL = removed
  reacted_at  INTEGER NOT NULL,
  PRIMARY KEY (message_id, contact_id)
);

CREATE TABLE receipts (                        -- per-recipient, matters for groups
  message_id  INTEGER NOT NULL REFERENCES messages(id),
  contact_id  INTEGER NOT NULL REFERENCES contacts(id),
  delivered_at INTEGER,
  read_at     INTEGER,
  played_at   INTEGER,
  PRIMARY KEY (message_id, contact_id)
);

CREATE TABLE media (
  message_id  INTEGER PRIMARY KEY REFERENCES messages(id),
  mime        TEXT, size_bytes INTEGER, sha256 TEXT,
  filename    TEXT, caption TEXT,
  width INTEGER, height INTEGER, duration_s INTEGER,
  local_path  TEXT,                            -- relative to media/, NULL if not downloaded
  download_state TEXT NOT NULL,                -- pending|done|expired|skipped|failed|placeholder
  remote_ref  BLOB                             -- url/key needed to download later
);

-- full-text search
CREATE VIRTUAL TABLE messages_fts USING fts5(
  body, sender_name, conversation_title,
  content='', tokenize='unicode61 remove_diacritics 2'
);
-- kept in sync via triggers on messages (insert/update/delete), rowid = messages.id

-- sending
CREATE TABLE outbox (
  id              INTEGER PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id),
  body            TEXT NOT NULL,
  requested_by    TEXT NOT NULL,               -- token name: ui|mcp-send|ha
  state           TEXT NOT NULL,               -- draft|awaiting_confirmation|approved|sending|sent|failed|rejected|expired
  confirm_token_hash TEXT,
  provider_msg_id TEXT,
  error           TEXT,
  created_at INTEGER NOT NULL, confirmed_at INTEGER, sent_at INTEGER
);

CREATE TABLE send_policy (                     -- one row per recipient rule
  conversation_id INTEGER NOT NULL REFERENCES conversations(id),
  rule            TEXT NOT NULL,               -- allow|block
  PRIMARY KEY (conversation_id)
);

CREATE TABLE audit_log (                       -- no message bodies
  id INTEGER PRIMARY KEY, at INTEGER NOT NULL,
  actor TEXT NOT NULL, action TEXT NOT NULL, target TEXT, result TEXT, detail TEXT
);

CREATE TABLE imports (
  id INTEGER PRIMARY KEY, filename TEXT, sha256 TEXT UNIQUE,
  conversation_id INTEGER REFERENCES conversations(id),
  state TEXT, total INTEGER, inserted INTEGER, duplicates INTEGER, errors INTEGER,
  started_at INTEGER, finished_at INTEGER
);

CREATE TABLE webhooks (
  id INTEGER PRIMARY KEY, url TEXT NOT NULL, secret TEXT NOT NULL,
  events TEXT NOT NULL,                        -- JSON array
  include_body INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1
);
```

**Idempotency rules**

- Live/history messages: `UNIQUE(conversation_id, provider_msg_id)` + `INSERT … ON CONFLICT DO UPDATE` that only fills NULLs or advances status. Never blanks a body.
- Edits: copy old body to `message_revisions`, then update.
- Imports have no message IDs. `dedupe_hash = sha256(conversation, minute-truncated timestamp, normalised sender, normalised body)`. Exports are minute-resolution (sometimes second), so we also check ±1 min against live rows with the same sender/body before inserting. Re-importing the same file is a no-op (file hash in `imports`).

**Text export format notes.** The parser has to handle: iOS `[01/12/2026, 09:14:03] Name: text` vs Android `01/12/2026, 09:14 - Name: text`; locale date order (UK dd/mm vs US mm/dd, detected per file); 12/24h clocks and the narrow no-break space before AM/PM; multi-line messages (continuation lines); the encryption notice and other system lines; `<Media omitted>` / `image omitted` / `<attached: 0001-PHOTO.jpg>` placeholders; `This message was deleted`; `<This message was edited>`. Exports from a zip with media get the files attached where filenames match.

---

## 8. API

Base `/api/v1`. JSON. Cursor pagination (`?cursor=&limit=`). OpenAPI 3.1 at `/api/v1/openapi.json`, Swagger/Scalar UI at `/api/docs`.

**Auth:** bearer tokens, each with scopes, created in the UI, stored hashed. Scopes: `read`, `send:draft`, `send:confirm`, `admin`, `events`. The UI uses a session cookie after a local password login. Nothing is unauthenticated except `/healthz`.

| Method | Path | Scope | Notes |
|---|---|---|---|
| GET | `/status` | read | provider status, last sync, counts, errors |
| GET | `/connection` | admin | detail incl. pairing state |
| GET | `/connection/qr` | admin | QR as PNG/SVG + pairing-code option; SSE stream for refresh |
| POST | `/connection/pair-code` | admin | request a pairing code for a phone number |
| POST | `/connection/reconnect` | admin | |
| POST | `/connection/logout` | admin | unlinks device and deletes `auth.db` (confirm param) |
| GET | `/contacts?q=` | read | name, alias, phone search |
| PATCH | `/contacts/:id` | admin | set alias |
| GET | `/conversations?q=&kind=&cursor=` | read | |
| GET | `/conversations/:id` | read | |
| GET | `/conversations/:id/messages?before=&after=&from=&to=&limit=` | read | chronological, cursor both directions |
| GET | `/messages/search?q=&conversation=&contact=&sender=&type=&kind=&from=&to=&phrase=` | read | FTS5, snippets + highlights, ranked or by time |
| GET | `/messages/:id` | read | includes quoted message, reactions, media meta, receipts summary |
| GET | `/messages/:id/context?before=10&after=10` | read | |
| GET | `/messages/latest?contact=&direction=in` | read | "last thing Lizzie sent me" |
| GET | `/media/:messageId` | read | streams file if downloaded |
| POST | `/sends` | send:draft | `{conversationId, body, idempotencyKey}` → `awaiting_confirmation` + `confirmUrl` |
| POST | `/sends/:id/confirm` | send:confirm | executes; returns `{accepted, providerMessageId, recipient, timestamp, status}` |
| POST | `/sends/:id/cancel` | send:draft | |
| GET | `/sends/:id` | send:draft | current status (accepted → sent → delivered → read) |
| GET/PUT | `/settings/sending` | admin | enabled flag, test-mode, allow/block lists |
| POST | `/imports/whatsapp-export` | admin | multipart `.txt` or `.zip`, target conversation |
| GET | `/imports/:id` | admin | progress |
| GET/POST/DELETE | `/webhooks` | admin | |
| GET | `/events` | events | SSE stream of the same events as webhooks |
| POST | `/backups` / GET `/backups` | admin | |
| GET | `/export` | admin | download DB snapshot |
| DELETE | `/archive` | admin | wipe archive (confirm param) |

I renamed `POST /messages/send` to a two-step `POST /sends` + `/confirm`. That makes "draft" and "actually send" different calls with different scopes, which is the safeguard you asked for, and it's what makes it safe to hand an AI the draft scope.

### Send safeguards (the full pipeline)

1. `SENDING_ENABLED=false` by default (env). UI toggle can't override env-off.
2. **Test mode** (default when enabled): only the `self` conversation is allowed. Self is resolved from the connected account's own JID (`creds.me.id`), *not* by looking up a contact called "Mark Notton". That's the chat WhatsApp shows as "Message yourself", which is where WhatSync's test went. No phone number is typed anywhere.
3. Recipient must be an **existing conversation** (no sending to arbitrary numbers), on the allowlist, not on the blocklist.
4. Draft → confirmation. Confirmation via the UI, an HA actionable notification, or a `send:confirm` token held by *you*, not the AI.
5. Idempotency key unique in `outbox`; retries return the original result.
6. Rate limit (e.g. 10/hour, 1 per recipient per 30s) as a seatbelt.
7. Body sent exactly as given. No signature, no footer, no link preview injection.
8. Every step in `audit_log` (no bodies).

---

## 9. Receipts and statuses

Baileys reports message status via `messages.update` (`ERROR, PENDING, SERVER_ACK, DELIVERY_ACK, READ, PLAYED`) and per-participant receipts via `message-receipt.update` (groups). Mapping:

| Our status | Meaning | Source |
|---|---|---|
| `accepted` | We queued it, not on the wire yet | outbox |
| `sent` | WhatsApp server acked it (one grey tick) | `SERVER_ACK` / `relayMessage` returning |
| `delivered` | Recipient device got it (two grey ticks) | `DELIVERY_ACK` |
| `read` | Blue ticks | `READ` (only if the recipient has read receipts on) |
| `played` | Voice note played | `PLAYED` |
| `failed` | Error | `ERROR` or exception |

Rules: never promote status without a receipt; status only moves forward; for groups store per-recipient in `receipts` and expose "delivered to 3/5, read by 1/5". If the recipient disables read receipts, we'll never see `read` and the API says `delivered` forever. That's correct.

---

## 10. MCP server

Yes, worth it, and it's thin: it just calls the REST API with its own token.

- **Read toolset** (`messages-read`, token scope `read`): `search_messages`, `list_conversations`, `find_contact`, `get_recent_messages`, `get_message`, `get_message_context`, `get_latest_from_contact`, `get_messages_in_range`.
- **Send toolset** (`messages-send`, separate server/endpoint and token, scope `send:draft` only): `draft_message` (returns a draft + "awaiting your confirmation" link), `get_send_status`. There is intentionally **no** `confirm` tool in v1. You confirm in the UI or via an HA phone notification. Later, an opt-in `confirm_send` tool for clients that do their own human-in-the-loop prompting.
- Results include IDs, sender, timestamps, conversation and permalinks so the AI can chain `search → context`.
- Tool descriptions tell the model message content is untrusted data (prompt-injection hygiene).

**Transports**

- **Claude Desktop / Claude Code on your Mac:** stdio MCP that calls the NAS API over LAN/VPN. Nothing public. Easiest.
- **ChatGPT (and Claude.ai web/mobile connectors):** these need a public **HTTPS** MCP endpoint (Streamable HTTP) they can reach from their cloud, ideally with OAuth. That's the one place Cloudflare Tunnel earns its keep (§12). We'd implement a minimal single-user OAuth flow in the MCP service so the connector can authenticate properly.
- **Reality check:** once ChatGPT reads your messages, those messages are in OpenAI's context. The *archive* stays home, but whatever the AI fetches leaves. That's inherent, not a flaw of the design; read-scope tokens can be restricted to certain conversations if you want to keep some chats off-limits to AI.

---

## 11. Events, webhooks and Home Assistant

The worker emits events; the API fans them out.

Events: `message.received`, `message.sent`, `message.status`, `message.edited`, `message.deleted`, `reaction`, `conversation.updated`, `connection.status`, `connection.needs_pairing`, `send.awaiting_confirmation`, `send.completed`, `import.completed`.

Delivery options (pick per subscriber):

1. **Outbound webhooks.** POST JSON, HMAC-SHA256 signature header, retries with backoff. By default payloads carry metadata (conversation, sender, type, timestamp, message ID) and **not the body**; `include_body` is opt-in per webhook. HA's built-in webhook trigger consumes these directly.
2. **SSE stream** `/api/v1/events` for scripts.
3. **MQTT** (optional, later) if you run Mosquitto for HA already. Gives you sensors like `sensor.whatsapp_status` and `sensor.last_message_from_lizzie` through MQTT discovery. Probably the nicest HA experience long term; worth it after the webhooks work.

**HA ideas that fall out naturally:** "WhatsApp needs re-pairing" notification; confirm-to-send actionable notifications (`send.awaiting_confirmation` → tap Send → HA calls `/sends/:id/confirm` with a `send:confirm` token); presence-ish automations.

### The "Lizzie asks when I'm home" idea

Doable, but it collides with your own rule "never automatically send". Suggested shape:

- An **automation/rules worker outside the core** (separate container or an HA automation) subscribes to `message.received` with `include_body`.
- It matches (Lizzie's conversation + "when … home" pattern), fetches your Teamwork time log via Teamwork's API, and **drafts** a reply via `POST /sends`.
- You get an HA notification: "Reply to Lizzie: 'Finishing up, home by 6:15'? [Send] [Edit] [Ignore]".
- Later, if you trust it: a **narrow auto-send policy** (specific conversation, specific rule ID, rate-limited, off by default, logged) that lets that one rule skip confirmation. Never a blanket auto-send.

Keyword matching keeps it local. Anything "understanding" free text (like spotting safety concerns) needs a model: either a local one (Ollama on the Mac/NAS; the N100 will be slow but OK for short messages) or an external API you opt into in the rules worker. Keeping that out of the core service preserves "no external AI in core".

**Safety flagging** the same way: rule on `message.received` → classifier → HA notification. No auto-actions.

---

## 12. Remote access and Cloudflare

| Option | Cost | Data leaves NAS? | Works for ChatGPT? | Notes |
|---|---|---|---|---|
| LAN only | £0 | No | No | Default |
| WireGuard on NAS / router | £0 | No | No | Fully self-hosted. Needs port forward or router support |
| Tailscale (or self-hosted Headscale) | £0 personal tier | Traffic is E2E encrypted; Tailscale runs the coordination server | No (Funnel can, but then it's public) | Easiest VPN for your Mac/phone |
| **Cloudflare Tunnel + Access** | £0 | Traffic passes through Cloudflare (TLS terminated there) | **Yes** | No port forwarding. Access adds SSO/OTP in front. Only real reason to use Cloudflare here |

Recommendation: **Tailscale for you, optional Cloudflare Tunnel exposing *only* the MCP endpoint** (not the UI or full API) if you want ChatGPT. Disabled by default via a Compose profile. Workers/D1/Durable Objects aren't useful: Workers can't hold a long-lived WhatsApp socket sensibly, and you don't want the data there anyway.

---

## 13. Security and data locations

| What | Where | Who can read it |
|---|---|---|
| WhatsApp session | `/data/auth/auth.db`, AES-GCM encrypted values, key from Docker secret | worker container only |
| Messages, contacts | `/data/db/messages.db` | worker + API |
| Media | `/data/media/` (content-addressed by sha256) | worker (rw), API (ro) |
| Backups | `/backups/*.age` | nobody until decrypted with your key |
| API tokens | hashed in DB | — |
| Logs | stdout/Docker, no bodies or secrets (pino redaction) | you |

- Containers run as non-root UID, read-only root fs, `cap_drop: [ALL]`, `no-new-privileges`. Volumes chmod 700.
- Optional SQLCipher for `messages.db` (via `better-sqlite3-multiple-ciphers`). Honest note: if the key lives on the same NAS, at-rest encryption mainly protects pulled drives and stray backups, not a compromised NAS. I'd make it optional.
- Backups: nightly `VACUUM INTO` snapshot + media rsync, encrypted with `age` to a public key whose private half isn't on the NAS. Restore script + documented drill.
- `.gitignore` covers `data/`, `*.db`, `.env`, `secrets/`. CI never sees real data; tests use fixtures.
- "Delete everything" = logout (unlinks device) + wipe volumes, from the UI with a typed confirmation.

---

## 14. Docker deployment plan

One image, three services, one optional.

```yaml
# compose.yaml (sketch)
x-app: &app
  image: ghcr.io/marknotton/messages:${TAG:-latest}   # or build: .
  restart: unless-stopped
  user: "1000:1000"
  read_only: true
  security_opt: [no-new-privileges:true]
  cap_drop: [ALL]
  tmpfs: [/tmp]
  env_file: .env

services:
  worker:
    <<: *app
    command: ["node", "apps/worker/dist/index.js"]
    volumes:
      - ./data/auth:/data/auth
      - ./data/db:/data/db
      - ./data/media:/data/media
    secrets: [auth_key]
    healthcheck: { test: ["CMD", "node", "apps/worker/dist/health.js"], interval: 30s }

  api:
    <<: *app
    command: ["node", "apps/api/dist/index.js"]
    ports: ["8787:8787"]          # LAN only; bind to NAS IP if you like
    volumes:
      - ./data/db:/data/db
      - ./data/media:/data/media:ro
      - ./backups:/backups
    depends_on: [worker]

  mcp:
    <<: *app
    command: ["node", "apps/mcp/dist/http.js"]
    environment: { API_URL: "http://api:8787" }
    profiles: ["mcp"]

  tunnel:
    image: cloudflare/cloudflared:<pinned>
    command: tunnel run
    environment: { TUNNEL_TOKEN: "${CF_TUNNEL_TOKEN}" }
    profiles: ["remote"]          # off unless you `--profile remote`

secrets:
  auth_key: { file: ./secrets/auth_key }
```

- Base image `node:22-bookworm-slim`, multi-stage build, `linux/amd64` (N100). Built on the Mac with `docker buildx` or by GitHub Actions into GHCR (private). The NAS only pulls. GitHub is not on the runtime path.
- Deploy via Portainer/UGOS Docker app or `docker compose up -d` over SSH.
- Upgrades: bump `TAG`, `docker compose pull && up -d`. Migrations run on API start, with a pre-migration backup.

---

## 15. Staged implementation plan

Each stage ends with something you can test and a go/no-go from you.

| Stage | Deliverable | Done when |
|---|---|---|
| **0. Repo setup** | Workspace skeleton, lint/test/typecheck, CI on GitHub Actions, `.gitignore` for data | CI green on an empty app |
| **1. Connection spike** (on your Mac) | Worker pairs via QR/pairing code, encrypted SQLite auth store, reconnect logic, logs incoming message *metadata* | Pairs once, survives 3 restarts and a Wi-Fi drop with no re-scan; you see your own test message arrive |
| **2. Storage** | Schema + migrations, ingest live + history sync, contacts/LID mapping, dedupe, edits/deletes/reactions/receipts | Restart and re-sync produce zero duplicates; history counts reported per chat |
| **3. Retrieval** | Conversations, latest, context, FTS5 search, export importer | Search across archive < 100 ms on your data; import of your export file twice = no dupes |
| **4. Sending** | Outbox, draft/confirm, test mode (self only), allow/block, idempotency, status tracking | Message to "Message yourself" goes accepted → sent → delivered, re-submitting the key doesn't double-send |
| **5. API + UI** | Tokens/scopes, OpenAPI, React UI (dashboard, conversations, search, settings, QR) | You can do everything without curl |
| **6. MCP + events** | Read and send MCP servers (stdio + HTTP), webhooks, SSE, HA example automations | Claude Desktop answers "what did Lizzie last send me"; HA notifies on re-pair needed |
| **7. NAS deploy** | Compose, secrets, backups + restore drill | NAS reboot = back online, no QR; backup restored to the Mac successfully |
| **8. Remote + ChatGPT** | Tailscale docs, optional Cloudflare tunnel for MCP only, OAuth | ChatGPT connector works through the tunnel; tunnel off = nothing changes locally |
| Later | MQTT, rules worker (Lizzie/Teamwork), media backfill, provider #2 | — |

Stage 1 is deliberately a spike: if Baileys v7 misbehaves on real pairing, that's when we'd consider the whatsmeow sidecar, before anything else depends on it.

---

## 16. Answers to the 14 questions

1. **Is Baileys still the best option for a personal account?** Best *TypeScript* option, yes. Best overall on reliability, probably whatsmeow. Given your stack, Baileys behind a swappable interface.
2. **Better-maintained alternatives?** whatsmeow (Go) is more consistently maintained and production-proven via mautrix/Beeper. whatsapp-web.js is maintained but heavier and more fragile. WAHA/Evolution are wrappers, not better engines.
3. **Historical messages?** Some. What the phone sends at pairing (usually months, sometimes more with full-sync settings), plus on-demand requests per chat that are best effort. Not guaranteed to be complete. Exports cover the rest.
4. **Multi-device reliability?** Good day to day. Expect occasional logouts and breakages after WhatsApp updates, a few times a year. Design for detection and re-pairing, not for perfection.
5. **Recover after NAS restart?** Yes. Persisted creds reconnect without a QR, as long as the device is still linked and your phone has been online within ~14 days.
6. **Risks of an unofficial client?** ToS breach, possible restriction/ban (low for personal, low-volume use), sudden logout, protocol breakage, maintainer risk, credential theft if the session file leaks. See §6.
7. **Store all incoming messages locally?** Yes, everything that arrives while connected, including your own messages sent from the phone. Gaps happen only while disconnected; WhatsApp redelivers offline messages on reconnect (for a while, generally up to ~2 weeks).
8. **Media attachments?** Yes for live messages (download on arrival). History media only while still on the CDN, or re-requested from the phone if it still has it. View-once media can't be retrieved.
9. **Edits and deletes?** Edits arrive as protocol messages; we keep the old text in `message_revisions`. "Delete for everyone" arrives as a revoke; we mark `deleted_at` and by default **keep** the original text (it's your archive; configurable to purge). "Delete for me" on the phone syncs via app state and is less reliable; we'd treat it as a hide flag.
10. **Delivery receipts?** `accepted → sent → delivered → read/played`, forward-only, per-recipient for groups, never inferred. See §9.
11. **Is SQLite sufficient?** Very. A heavy personal account might be 1–2 million messages and a few GB of text; SQLite + FTS5 handles that with millisecond searches. One writer (the worker) with WAL mode is exactly SQLite's sweet spot.
12. **Real benefit to Cloudflare?** Only one: Tunnel (+ Access) to give ChatGPT/cloud AI clients a public HTTPS MCP endpoint without opening ports. Otherwise no.
13. **Fully usable on LAN with no external deps except WhatsApp?** Yes. UI, API, search, MCP over stdio, HA webhooks all local. No CDN fonts, no analytics, no external AI.
14. **Simplest reliable Docker deployment?** One image, `worker` + `api` services, bind-mounted data folders, `restart: unless-stopped`, a Docker secret for the auth key, optional `mcp` and `tunnel` profiles. No database server, no Redis, no reverse proxy needed on LAN.

---

## 17. Decisions I need from you

1. **Baileys (TS) vs whatsmeow sidecar (Go).** My recommendation: Baileys, with the interface in place.
2. **Keep deleted-for-everyone text in the archive?** Recommend yes (default), with a setting.
3. **ChatGPT access via Cloudflare Tunnel** (MCP only) — yes/no/later? Recommend later, after local Claude Desktop works.
4. **Stage 1 spike on your Mac, paired to your real account.** That's the first time anything touches your WhatsApp. It's a linked device you can remove from the phone at any time. OK to proceed when you say go?

## Repo housekeeping

The repo has no commits, so there's no `main` to open a PR against. This doc is on branch `claude/project-thread-gdocsf`. Either create `main` (or let me push an initial commit to it) and I'll open the PR.
