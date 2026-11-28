# Self-hosting on your own server

The same app runs on Node with a local SQLite file instead of Cloudflare Workers + D1.
Cloudflare still provides the address and the login: a Cloudflare Tunnel carries traffic to
the server (outbound only, no port forwarding, no firewall rules), and Cloudflare Access stays
in front of `mtg-deck-planner.wardtechnet.com`. The app still verifies the Access token on
every `/api` and `/mcp` request, so the Claude and ChatGPT connectors work unchanged.

Why: the D1 free plan caps a database at 500 MB and 100,000 written rows a day. The full
catalog with Commander Spellbook combos and rulings is about 500 MB, and a refresh writes
several hundred thousand rows.

## 1. Create the VM (ESXi)

Ubuntu Server 24.04 LTS, 2 vCPU, 4 GB RAM, 32 GB disk, LAN network, OpenSSH server ticked.

## 2. Install

SSH in as your user and run:

```bash
curl -fsSL https://raw.githubusercontent.com/jonjward314/mtg-deck-planner/main/selfhost/install.sh | bash
```

This installs Node 22 and cloudflared, puts the app in `/opt/mtg-deck-planner` and the database
in `/var/lib/mtg-deck-planner/mtg.sqlite`, starts the app on `127.0.0.1:8787`, and loads the card
catalog: Scryfall cards and rulings, Spellbook combos, and the Comprehensive Rules. Re-run the
same command later to update the app.

Services:

| Unit | What |
|---|---|
| `mtg-deck-planner.service` | the site, API and MCP server |
| `mtg-refresh.timer` | catalog refresh, Mondays 03:17 |
| `mtg-autodeploy.timer` | deploy on push: every 2 minutes, pulls new commits on `main`, runs the tests, backs up, migrates and restarts. A commit that fails tests or doesn't start is skipped and the running version stays |
| `mtg-backup.timer` | nightly backup to `/var/lib/mtg-deck-planner/backups` (keeps 14) |

Logs: `journalctl -u mtg-deck-planner -f`; deploys: `journalctl -u mtg-autodeploy`. Refresh now: `sudo systemctl start mtg-refresh`.

## 3. Bring your decks and collection over from D1 (one time)

This only reads from D1. Put the D1 token in the server's terminal, never in a chat:

```bash
cd /opt/mtg-deck-planner
read -rs CLOUDFLARE_API_TOKEN && export CLOUDFLARE_API_TOKEN   # paste the token, press Enter
sudo -u mtgdp -E env DB_PATH=/var/lib/mtg-deck-planner/mtg.sqlite npm run selfhost:import-d1
```

## 4. Switch the address to the tunnel

1. Zero Trust > Networks > Tunnels > **Create a tunnel** > Cloudflared. Name it `mtg-deck-planner`.
   Copy the `sudo cloudflared service install <token>` command and run it on the server. The
   tunnel shows **Healthy**.
2. Workers & Pages > mtg-deck-planner > Settings > **Domains & Routes**: remove the custom
   domain `mtg-deck-planner.wardtechnet.com`. That frees the DNS name.
3. Back in the tunnel: **Public hostname** > Add. Subdomain `mtg-deck-planner`, domain
   `wardtechnet.com`, service **HTTP** `localhost:8787`. Save.
4. Open https://mtg-deck-planner.wardtechnet.com. You sign in through Access as before.

The Access application, its policy, Managed OAuth and the connectors don't change.

Afterwards, stop the Worker from redeploying: Workers & Pages > mtg-deck-planner > Settings >
Build > disconnect the repository (or delete the Worker). The GitHub Actions weekly refresh
targets D1. Disable it under Actions > Refresh card catalog > Disable workflow.

## Rolling back

Re-add the Worker's custom domain (after removing the tunnel's public hostname). D1 still has
the data as of the move.
