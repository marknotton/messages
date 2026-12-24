# Deploying to the NAS

## First install

```bash
git clone https://github.com/marknotton/messages && cd messages
./scripts/setup.sh
docker compose up -d --build
```

Open `http://<nas>:8787`, sign in with `secrets/admin_password`, and scan the QR under Settings.

## Moving from the Mac

Keeps the collected history and needs no new QR. **Stop the Mac first: two copies of one session knock each other off.**

1. On the Mac, stop `npm start` (or the stage 1 worker).
2. On the NAS run `./scripts/setup.sh`, then copy the Mac's `data/` folder and `secrets/auth_key` over the NAS ones.
3. `docker compose up -d --build`
4. Once it shows connected, delete `data/` and `secrets/` on the Mac.

## Updating

```bash
git pull && docker compose up -d --build
```

Back up first (Settings, "Back up now"). Database migrations run on start.

## Backups

Written nightly to `backups/`, 14 kept. Keep `secrets/backup_passphrase` somewhere else. Media is not included, so copy `data/media/` with your normal NAS backup. The WhatsApp session is deliberately left out: after a restore you re-pair.

```bash
docker compose stop
mv data/db/messages.db data/db/messages.db.old && rm -f data/db/messages.db-wal data/db/messages.db-shm
docker compose run --rm -v ./secrets/backup_passphrase:/secrets/backup_passphrase:ro -e DATA_DIR=/data \
  -e BACKUP_PASSPHRASE_FILE=/secrets/backup_passphrase api \
  node --import tsx apps/api/src/cli.ts restore /backups/<file>.db.enc
docker compose up -d
```

## Remote access

**Tailscale** (recommended): install it on the NAS and your devices, then use `http://<nas-tailscale-name>:8787`. Nothing is public. Don't port-forward 8787: it is plain HTTP, meant for your LAN and VPN only.

**Cloudflare Tunnel** is only for ChatGPT / Claude.ai, see [ai.md](ai.md). It exposes the MCP service alone, never the API or web UI.
