#!/usr/bin/env bash
# Deploy on push: every 2 minutes (mtg-autodeploy.timer) check GitHub for new commits on the
# branch. If there are any, check them out, install dependencies, run the tests, and only if
# they pass apply migrations and restart the app. A failing commit is skipped and the running
# version stays. Logs: journalctl -u mtg-autodeploy
set -euo pipefail
APP="${APP:-/opt/mtg-deck-planner}"
DATA="${DATA:-/var/lib/mtg-deck-planner}"
BRANCH="${BRANCH:-main}"
SVC_USER="${SVC_USER:-mtgdp}"
as_app() { runuser -u "$SVC_USER" -- "$@"; }
# Try once a second, up to 30 times, so a slow start isn't mistaken for a broken one.
healthy() {
  for _ in $(seq 30); do
    sleep 1
    curl -sf -m 5 -o /dev/null http://127.0.0.1:8787/ && return 0
  done
  return 1
}
cd "$APP"

as_app git fetch -q origin "$BRANCH"
current=$(as_app git rev-parse HEAD)
target=$(as_app git rev-parse "origin/$BRANCH")
[ "$current" = "$target" ] && exit 0
skip_file="$DATA/.autodeploy-skip"
if [ -f "$skip_file" ] && [ "$(cat "$skip_file")" = "$target" ]; then exit 0; fi

echo "New commit on $BRANCH: ${current:0:7} -> ${target:0:7}"
as_app git checkout -q --detach "$target"
lock_changed=$(as_app git diff --name-only "$current" "$target" -- package-lock.json package.json | wc -l)
if [ "$lock_changed" -gt 0 ] || [ ! -d node_modules ]; then
  as_app npm ci --no-audit --no-fund --loglevel=error
fi
if ! as_app env NODE_OPTIONS=--disable-warning=ExperimentalWarning npm test >/tmp/mtg-autodeploy-test.log 2>&1; then
  echo "Tests failed on ${target:0:7}; staying on ${current:0:7}."
  tail -40 /tmp/mtg-autodeploy-test.log
  as_app git checkout -q --detach "$current"
  [ "$lock_changed" -gt 0 ] && as_app npm ci --no-audit --no-fund --loglevel=error
  echo "$target" > "$skip_file"
  exit 1
fi
# Back up before schema changes, then migrate and restart.
DATA="$DATA" bash "$APP/selfhost/backup.sh" >/dev/null || true
as_app env DB_PATH="$DATA/mtg.sqlite" NODE_OPTIONS=--disable-warning=ExperimentalWarning npm run -s selfhost:migrate
systemctl restart mtg-deck-planner.service
if healthy; then
  echo "Deployed ${target:0:7}: $(as_app git log -1 --format=%s)"
  rm -f "$skip_file"
else
  echo "App didn't answer after deploying ${target:0:7}; rolling back to ${current:0:7}."
  as_app git checkout -q --detach "$current"
  [ "$lock_changed" -gt 0 ] && as_app npm ci --no-audit --no-fund --loglevel=error
  systemctl restart mtg-deck-planner.service
  echo "$target" > "$skip_file"
  exit 1
fi
