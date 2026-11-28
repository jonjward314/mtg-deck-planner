# CLAUDE.md

Private MTG Commander deck planner: one Cloudflare Worker (TypeScript) plus D1, a static UI in `public/`, and MCP at `/mcp`. Start with README.md.

## Rules

- Facts come from code. Card data, legality, ownership, prices and odds are computed by tools in `src/`. Don't hard-code card facts or let prompts assert them.
- Decks are immutable revisions. Change the card list only through `createProposal` and `applyProposal`, or a re-import that makes a new revision. Every mutation writes `audit_events`.
- Add a capability once, in `src/tools.ts`. Both the web API and MCP use it.
- D1 allows 100 bound parameters per statement. Use `json_each(?)` for id lists, and chunk multi-row inserts. The test D1 stand-in throws past 100 so violations show up in tests.
- Fail closed on auth (`src/access.ts`). `DEV_BYPASS_ACCESS` only works on localhost and belongs only in `.dev.vars`.
- Privacy: never commit collection exports, decklists, or anything from the owner's old project. Tests use made-up cards (`test/helpers.ts`). Never put tokens in code, docs or chat.
- `vendor/mtg-edh-mcp/` is upstream code. Patch it only when needed, and record the patch in `VENDORED.md`.

## Commands

- `npm test`: node:test with a node:sqlite D1 shim. Builds a synthetic catalog with the real builder.
- `npm run typecheck`
- `npm run cards:build` and `npm run cards:load:remote`: run on the owner's PC (Scryfall is blocked from the cloud).
