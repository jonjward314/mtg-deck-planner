#!/usr/bin/env bash
# Nightly backup of the self-hosted database: a consistent copy (VACUUM INTO), gzipped,
# keeping the newest 14. Run by mtg-backup.timer; safe to run by hand.
set -euo pipefail
DATA="${DATA:-/var/lib/mtg-deck-planner}"
OUT="${BACKUP_DIR:-$DATA/backups}"
mkdir -p "$OUT"
f="$OUT/mtg-$(date +%Y%m%d-%H%M).sqlite"
sqlite3 "$DATA/mtg.sqlite" "VACUUM INTO '$f'"
gzip -f "$f"
ls -1t "$OUT"/mtg-*.sqlite.gz | tail -n +15 | xargs -r rm -f
echo "Backed up to $f.gz"
