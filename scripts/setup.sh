#!/bin/sh
# Creates the data folders and secrets. Safe to run again: nothing is overwritten
set -eu
cd "$(dirname "$0")/.."
umask 077
mkdir -p data/auth data/db data/media data/spool backups secrets
[ -f secrets/auth_key ] || head -c 32 /dev/urandom | base64 > secrets/auth_key
[ -f secrets/admin_password ] || head -c 18 /dev/urandom | base64 | tr '+/' '-_' > secrets/admin_password
[ -f secrets/backup_passphrase ] || head -c 30 /dev/urandom | base64 > secrets/backup_passphrase
[ -f .env ] || { cp .env.example .env; sed -i.bak "s/^PUID=.*/PUID=$(id -u)/; s/^PGID=.*/PGID=$(id -g)/" .env; rm -f .env.bak; }
echo "Admin password is in secrets/admin_password"
echo "Copy secrets/backup_passphrase somewhere off this machine, backups are useless without it"
