# MTG Deck Planner

A private Commander deck planner at **https://mtg-deck-planner.wardtechnet.com**. It works from a phone or a laptop, and an AI assistant can use it through an MCP server.

**Design rule:** deterministic code owns the facts: cards, legality, color identity, Game Changers, what you own, prices, curve, mana and draw odds. The AI reasons on top of those facts. Deck lists change only through reviewed proposals, and each applied proposal makes a new immutable revision.

## What it does

- **Decks:**
  - Import a list from Moxfield, Archidekt, MTGA or plain text.
  - Preview what resolved, then save.
  - Every change is a new revision. You can diff revisions and export a list.
  - Mark a deck as *built* and its cards count as owned. ManaBox leaves deck-assigned cards out of collection exports, so this keeps ownership counts right.
- **Checks:**
  - Commander legality, color identity and bans (rules engine from mtg-edh-mcp).
  - Game Changer count and the bracket floor it implies.
  - Curve, roles and mana base.
  - Exact hypergeometric draw odds.
  - Commander Spellbook combos that are complete or one card away. Template requirements stay visible.
  - Comprehensive Rules search (`rules_search`, `rule_get`) with rule numbers to cite, and official card rulings in `card_get`.
- **Proposals:** you or the AI propose adds and cuts, each with a reason. You see validation plus before/after metrics, then apply or reject.
- **Card pools:**
  - Upload CSV exports from ManaBox, Moxfield, Archidekt, Deckbox or Dragon Shield, or a plain list. Big files upload in chunks.
  - Analytics: value, color identity, types, curve, Game Changers and commander candidates.
  - Scryfall-syntax search over just your cards.
  - "What can I build for this commander?"
- **Search:** Scryfall syntax over the whole catalog (`t:creature id<=ubr o:"draw a card" mv<=3`), showing owned counts.

## How it's built

```
phone / laptop ──► Cloudflare Access (owner only) ──► Node app ┬─ /            static UI (public/)
AI assistant ────► Access Managed OAuth ─────────────►        ├─ /api/tools/* JSON API for the UI
                                                              ├─ /mcp         MCP (JSON-RPC, Streamable HTTP)
                                                              └─ SQLite: cards, printings, rulings, rules, combos, decks, pools, proposals, audit
```

- `src/tools.ts` is a single tool registry. The web UI and the MCP server both call it, so they behave the same.
- `src/access.ts` verifies the Access JWT on every API and MCP call: signature, audience, issuer and expiry. If it can't verify, it refuses.
- `vendor/mtg-edh-mcp/` holds vendored pure modules (MIT) for rules validation, the mana model, roles, stats and the Scryfall query compiler. See `vendor/mtg-edh-mcp/VENDORED.md`.
- `tools/build-catalog.ts` turns Scryfall bulk data and Commander Spellbook variants into SQL. `tools/load-catalog.ts` loads that SQL into the SQLite file. The server runs both weekly (docs/SELFHOST.md).

More detail is in [docs/DEPLOY.md](docs/DEPLOY.md) (setup, catalog loading, connecting Claude) and [docs/OSS-REVIEW.md](docs/OSS-REVIEW.md) (what was reused and why).

## Develop

```sh
npm install
npm test            # node:test with a node:sqlite stand-in for D1 and a synthetic catalog
npm run typecheck
echo 'DEV_BYPASS_ACCESS="1"' > .dev.vars     # local only; never deployed
npm run db:migrate:local
npx wrangler dev --local-upstream localhost:8787
```

## Privacy

Your collection and decks live only in the server's SQLite file, behind Access. Tests use made-up cards. Don't commit exports, decklists or anything from `data/`. The `.gitignore` already excludes `data/` and `build/`.

Card data and rulings come from [Scryfall](https://scryfall.com), the Comprehensive Rules from Wizards of the Coast, and combos from [Commander Spellbook](https://commanderspellbook.com). Magic: The Gathering is © Wizards of the Coast. This is an unofficial private tool.

Self-hosting on your own server (Node + SQLite behind a Cloudflare Tunnel): see [docs/SELFHOST.md](docs/SELFHOST.md).
