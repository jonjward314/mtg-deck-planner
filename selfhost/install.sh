#!/usr/bin/env bash
# Install MTG Deck Planner on a fresh Ubuntu Server 24.04 VM (run as your normal user):
#   curl -fsSL https://raw.githubusercontent.com/jonjward314/mtg-deck-planner/main/selfhost/install.sh | bash
#
# Sets up: Node 22, the app in /opt/mtg-deck-planner, its database in /var/lib/mtg-deck-planner,
# systemd services for the app (127.0.0.1:8787), a weekly catalog refresh, nightly backups, and
# cloudflared, and deploy-on-push (every push to main is tested and deployed within ~2 minutes).
# It does not open any ports. Re-running it is safe and updates the app.
set -euo pipefail

REPO="${REPO:-https://github.com/jonjward314/mtg-deck-planner.git}"
BRANCH="${BRANCH:-main}"
APP=/opt/mtg-deck-planner
DATA=/var/lib/mtg-deck-planner
BACKUPS="$DATA/backups"
SVC_USER=mtgdp

say() { printf '\n\033[1m== %s\033[0m\n' "$*"; }

say "Packages (git, curl, Node 22, cloudflared)"
sudo apt-get update -qq
sudo apt-get install -y -qq git curl ca-certificates gnupg sqlite3 >/dev/null
if ! node -v 2>/dev/null | grep -qE '^v(2[2-9]|[3-9][0-9])\.'; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - >/dev/null
  sudo apt-get install -y -qq nodejs >/dev/null
fi
if ! command -v cloudflared >/dev/null; then
  sudo mkdir -p --mode=0755 /usr/share/keyrings
  curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg | sudo tee /usr/share/keyrings/cloudflare-main.gpg >/dev/null
  echo "deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main" | sudo tee /etc/apt/sources.list.d/cloudflared.list >/dev/null
  sudo apt-get update -qq && sudo apt-get install -y -qq cloudflared >/dev/null
fi
echo "node $(node -v), cloudflared $(cloudflared --version | head -1 | awk '{print $3}')"

say "App user and folders"
id "$SVC_USER" >/dev/null 2>&1 || sudo useradd --system --home "$DATA" --shell /usr/sbin/nologin "$SVC_USER"
sudo mkdir -p "$APP" "$DATA" "$BACKUPS"
sudo chown -R "$SVC_USER:$SVC_USER" "$DATA"
sudo chmod 750 "$DATA"

say "App code ($BRANCH)"
if [ -d "$APP/.git" ]; then
  sudo -u "$SVC_USER" git -C "$APP" fetch -q origin "$BRANCH"
  sudo -u "$SVC_USER" git -C "$APP" checkout -q --detach "origin/$BRANCH"
else
  sudo chown "$SVC_USER:$SVC_USER" "$APP"
  sudo -u "$SVC_USER" git clone -q --branch "$BRANCH" "$REPO" "$APP"
fi
sudo -u "$SVC_USER" -H bash -c "cd $APP && npm ci --no-audit --no-fund --loglevel=error"

say "Database"
sudo -u "$SVC_USER" -H bash -c "cd $APP && DB_PATH=$DATA/mtg.sqlite npm run -s selfhost:migrate"

say "systemd services"
sudo tee /etc/systemd/system/mtg-deck-planner.service >/dev/null <<UNIT
[Unit]
Description=MTG Deck Planner (web, API and MCP)
After=network-online.target
Wants=network-online.target

[Service]
User=$SVC_USER
WorkingDirectory=$APP
Environment=DB_PATH=$DATA/mtg.sqlite
Environment=PORT=8787
Environment=HOST=127.0.0.1
Environment=NODE_OPTIONS=--disable-warning=ExperimentalWarning
ExecStart=/usr/bin/npx tsx tools/serve.ts
Restart=on-failure
RestartSec=5
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=$DATA
PrivateTmp=true

[Install]
WantedBy=multi-user.target
UNIT

sudo tee /etc/systemd/system/mtg-refresh.service >/dev/null <<UNIT
[Unit]
Description=MTG Deck Planner catalog refresh (Scryfall, rulings, Spellbook combos, Comprehensive Rules)

[Service]
Type=oneshot
User=$SVC_USER
WorkingDirectory=$APP
Environment=DB_PATH=$DATA/mtg.sqlite
Environment=NODE_OPTIONS=--max-old-space-size=3072 --disable-warning=ExperimentalWarning
ExecStart=/usr/bin/npm run -s selfhost:refresh
UNIT
sudo tee /etc/systemd/system/mtg-refresh.timer >/dev/null <<UNIT
[Unit]
Description=Weekly MTG catalog refresh

[Timer]
OnCalendar=Mon *-*-* 03:17:00
Persistent=true
RandomizedDelaySec=10m

[Install]
WantedBy=timers.target
UNIT

sudo tee /etc/systemd/system/mtg-backup.service >/dev/null <<UNIT
[Unit]
Description=MTG Deck Planner nightly database backup (keeps 14)

[Service]
Type=oneshot
User=$SVC_USER
Environment=DATA=$DATA
ExecStart=/bin/bash $APP/selfhost/backup.sh
UNIT
sudo tee /etc/systemd/system/mtg-backup.timer >/dev/null <<UNIT
[Unit]
Description=Nightly MTG Deck Planner backup

[Timer]
OnCalendar=*-*-* 02:30:00
Persistent=true

[Install]
WantedBy=timers.target
UNIT

sudo tee /etc/systemd/system/mtg-autodeploy.service >/dev/null <<UNIT
[Unit]
Description=MTG Deck Planner deploy-on-push (pull $BRANCH, test, migrate, restart)
After=network-online.target

[Service]
Type=oneshot
Environment=APP=$APP DATA=$DATA BRANCH=$BRANCH SVC_USER=$SVC_USER
ExecStart=/bin/bash $APP/selfhost/autodeploy.sh
UNIT
sudo tee /etc/systemd/system/mtg-autodeploy.timer >/dev/null <<UNIT
[Unit]
Description=Check GitHub for new commits every 2 minutes

[Timer]
OnBootSec=1min
OnUnitActiveSec=2min

[Install]
WantedBy=timers.target
UNIT

sudo systemctl daemon-reload
sudo systemctl enable --now mtg-deck-planner.service mtg-refresh.timer mtg-backup.timer mtg-autodeploy.timer >/dev/null
sudo systemctl restart mtg-deck-planner.service

cards=$(sqlite3 "file:$DATA/mtg.sqlite?mode=ro" "SELECT COUNT(*) FROM cards" 2>/dev/null || echo 0)
if [ "$cards" = "0" ]; then
  say "First card catalog load (a few minutes)"
  sudo systemctl start mtg-refresh.service
fi

sleep 2
say "Status"
systemctl --no-pager --lines=0 status mtg-deck-planner.service | head -3 || true
curl -s -o /dev/null -w "Local check: HTTP %{http_code} from http://127.0.0.1:8787/ (expected 200)\n" http://127.0.0.1:8787/ || true
sqlite3 "file:$DATA/mtg.sqlite?mode=ro" "SELECT 'cards', COUNT(*) FROM cards UNION ALL SELECT 'combos', COUNT(*) FROM combos UNION ALL SELECT 'rules', COUNT(*) FROM rules UNION ALL SELECT 'rulings', COUNT(*) FROM rulings;" 2>/dev/null || true

if ! systemctl is-active --quiet cloudflared; then
  cat <<'NEXT'

Next: connect the Cloudflare Tunnel.
  1. In Cloudflare Zero Trust: Networks > Tunnels > Create a tunnel > Cloudflared, name it mtg-deck-planner.
  2. Copy the token from the "sudo cloudflared service install <TOKEN>" command it shows,
     and run that command here in this terminal. Don't paste the token anywhere else.
  3. Public hostname: mtg-deck-planner.wardtechnet.com, service http://localhost:8787
NEXT
fi
echo
echo "Done."
