# Open-source review: what we reused

I reviewed existing MTG MCP and deckbuilding projects (November 2026) to avoid rebuilding solved pieces.

| Project | Language / license | Verdict |
|---|---|---|
| **AlrikOlson/mtg-edh-mcp** | TypeScript, MIT | **Ported.** It has the strongest deterministic core of the group. Its Commander rules validation covers color identity, partners, backgrounds and companions. It also has a mana model, role heuristics, stats, a Scryfall query parser, and a SQL compiler that targets a card schema close to D1. The pure modules are vendored in `vendor/mtg-edh-mcp/` and documented in `VENDORED.md`. Its server, CLI, and file-based deck store weren't brought over. Here, D1 holds decks and revisions instead. |
| bmurdock/scryfall-mcp | TypeScript, MIT | Not reused. It wraps the live Scryfall API. We keep a local catalog in D1 for speed, offline determinism, and owned-card joins. |
| gregario/mtg-oracle | TypeScript, MIT | Not reused. Its card and rules lookup overlaps with the vendored modules. |
| j4th/mtg-mcp-server | Python, MIT | Not reused. It's Python, so it doesn't fit a Worker. It informed which tools to offer (EDHREC and Spellbook lookups). |
| nathanmartins/mtg-mcp | MIT | Not reused. It overlaps with the above. |
| brunocmattos/mtg-brain | local database | Not reused. It's local-first, so it doesn't fit the hosted, phone-friendly goal. Its combo-database approach matches ours. |

Data sources:

- **Scryfall** bulk data (`oracle_cards`, `default_cards`), loaded by `tools/build-catalog.ts`.
- **Commander Spellbook** variants for combos. The builder takes either the old mtgaid project's compact JSONL or the official bulk file.

From the old mtgaid project, I kept these ideas:

- ManaBox CSV handling.
- The rule that cards in built decks count as owned.
- Spellbook "uses vs requires" combo templates.
- Grounding every claim in tool output.
