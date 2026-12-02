# Vendored from mtg-edh-mcp

- Upstream: https://github.com/AlrikOlson/mtg-edh-mcp
- Commit: `c1e2814191a1a91f4c81883ff71a2524ce1a559f` (fetched 2026-11-28)
- License: MIT, see `LICENSE` (copyright 2026 Alrik Olson). `THIRD_PARTY_NOTICES.md` is copied too.

## What is here

Only the pure TypeScript modules that run anywhere (no Node APIs, no native SQLite),
plus their type imports. They are copied as the import closure of:

- `src/validate/index.ts`: Commander legality (size, singleton, color identity, banlist,
  commander eligibility, partners/backgrounds/doctors, companions).
- `src/analyze/mana.ts`, `stats.ts`, `roles.ts`: mana-base model, curve/composition,
  role classification and role-coverage gaps.
- `src/query/*` and `src/index/queryEval.ts`: Scryfall-style query parser and its
  compiler to parameterized SQL over the card index.
- `src/index/map.ts` and `src/index/schema.ts`: Scryfall card mapping and the card
  index schema (used by our D1 migration and loader).
- `src/deck/decklist.ts`: decklist parsing.

Their tests are not copied. Our tests in `test/` cover the behavior we depend on.

## Local patches

1. `src/types/errors.ts`: replaced `import type { CallToolResult } from "@modelcontextprotocol/server"`
   with an equivalent local structural type. No runtime change.

2. `src/analyze/mechanics.ts`: the "tap N untapped permanents" cost pattern now accepts four, five and six
   (it stopped at three, so a commander's fourth ability was reported as an unrecognized cost).
3. `src/analyze/roles.ts`: "indestructible counter" no longer counts as the protection role (Mondrak,
   Glory Dominus was labelled protection for it).

`src/index/queryEval.ts` uses `Buffer` for cursors; the Worker enables `nodejs_compat`
so it runs unchanged.

## Updating

Re-copy the same file list from a newer upstream commit, re-apply the patch above,
update the commit hash here, and run `npm test`.
