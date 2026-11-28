# Deploy and connect

Already done in the Cloudflare dashboard:

- The `wardtechnet.com` zone is active on Cloudflare.
- D1 database `mtg-deck-planner-db` exists.
- An Access application covers `mtg-deck-planner.wardtechnet.com` with an owner-only policy.
- Its AUD tag and team domain are in `wrangler.toml` under `[vars]`. They identify the app but aren't secrets.

## 1. Deploy on push (Workers Builds)

1. In Cloudflare, go to **Workers & Pages → Create → Import a repository**. Pick `jonjward314/mtg-deck-planner`.
2. Project name: `mtg-deck-planner` (it must match `name` in `wrangler.toml`).
3. Build command: `npm ci`
4. Deploy command: `npm run deploy`. This applies D1 migrations and then runs `wrangler deploy`.
5. Production branch: `main`. Builds on other branches can stay off. `preview_urls = false` is set in `wrangler.toml` anyway.

The custom domain route is in `wrangler.toml`, so the first deploy attaches `mtg-deck-planner.wardtechnet.com`. If migrations fail with a permissions error, give the build's API token **D1: Edit** under the Workers Builds settings.

## 2. Load the card catalog (on wnet-aeolian)

Scryfall can't be reached from the cloud build. Run this on the PC, from a clone of the repo. Wrangler needs Node.js 22.12 or newer.

```powershell
npm install
npx wrangler login                     # one-time browser sign-in; no token is pasted anywhere
npm run cards:build -- --spellbook "<path to old project>\data\spellbook\variants.jsonl"
npm run cards:load:remote
```

- `cards:build` downloads Scryfall's current `oracle_cards` and `default_cards` bulk files. Pass `--oracle FILE` or `--default FILE` to use local copies (`.json`, `.jsonl` or `.gz`).
- `--spellbook` takes the old project's compact JSONL or the official `variants.json` bulk file. Leave it out to skip combos.
- The load starts with `000_reset.sql`, so re-running it later is a safe full refresh.

To check the result, open the site. The footer shows the card count and the snapshot date.

## 3. Connect Claude (MCP)

1. In Zero Trust, open **Access → Applications → mtg-deck-planner**. Enable **Managed OAuth** (sometimes listed as OAuth for MCP clients). Allow the redirect URL `https://claude.ai/api/mcp/auth_callback`.
2. In Claude, go to **Settings → Connectors → Add custom connector**. Enter URL `https://mtg-deck-planner.wardtechnet.com/mcp`.
3. Sign in through Access when prompted. The Worker sees the same Access identity as in the browser.

The server's instructions tell the assistant to use tools for every fact. It must show proposals with before/after metrics, and it can apply a proposal only after you say so.

## 4. Optional: import your existing data

From the site:

- **My cards → New pool "Collection" → Upload** `All Cards.csv` (the ManaBox export).
- **Decks → Import** for each list in the old project's `Decks/` folder. Mark the ones that are physically built.
