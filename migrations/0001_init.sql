-- MTG Deck Planner: initial schema (Cloudflare D1 / SQLite).
--
-- Part 1 is the card index schema from mtg-edh-mcp (vendor/mtg-edh-mcp/src/index/schema.ts,
-- CARD_INDEX_VERSION 2), copied verbatim so the vendored Scryfall-query compiler
-- (queryEval.ts) runs unchanged against D1.
--
-- Part 2 is this app's own data: decks with immutable revisions, card pools (what you
-- own), reviewed change proposals, and an audit log.
--
-- Invariants (from the research brief):
--   * A card identity (oracle_id) is not a printing, and a printing is not a physical copy.
--   * Deck revisions are immutable. Changes create a new revision from a reviewed proposal.
--   * Deck composition is separate from what you own.
--   * Every mutation writes an audit event.

-- ===== Part 1: card index (from mtg-edh-mcp) =====
CREATE TABLE cards (
  oracle_id            TEXT PRIMARY KEY,
  name                 TEXT NOT NULL,
  mv                   REAL NOT NULL,
  type_line            TEXT NOT NULL,
  -- Sorted WUBRG letters, e.g. "BG"; "" for colorless. (color identity)
  color_identity       TEXT NOT NULL,
  -- Sorted WUBRG face colors; "" for colorless.
  colors               TEXT NOT NULL DEFAULT '',
  legalities_commander TEXT NOT NULL,
  oracle_text          TEXT NOT NULL,
  -- Space-joined lowercased keywords for LIKE filtering.
  keywords             TEXT NOT NULL DEFAULT '',
  -- Numeric power/toughness/loyalty; NULL when non-numeric (e.g. "*") or absent.
  pow                  REAL,
  tou                  REAL,
  loy                  REAL,
  -- Representative (oracle-level) prices; NULL when unpriced.
  price_usd            REAL,
  price_eur            REAL,
  price_tix            REAL,
  is_commander_eligible INTEGER NOT NULL DEFAULT 0,
  -- On WotC's official Game Changers list (Scryfall bulk game_changer flag).
  is_game_changer      INTEGER NOT NULL DEFAULT 0,
  -- The full §4 Card object (printings filled at read time from the join).
  card                 TEXT NOT NULL
);

CREATE INDEX idx_cards_ci ON cards(color_identity);
CREATE INDEX idx_cards_mv ON cards(mv);
CREATE INDEX idx_cards_type ON cards(type_line);
CREATE INDEX idx_cards_legal_cmdr ON cards(legalities_commander);
CREATE INDEX idx_cards_colors ON cards(colors);
CREATE INDEX idx_cards_pow ON cards(pow);
CREATE INDEX idx_cards_tou ON cards(tou);

CREATE VIRTUAL TABLE cards_fts USING fts5(oracle_id UNINDEXED, name, oracle_text);

CREATE TABLE printings (
  oracle_id        TEXT NOT NULL,
  scryfall_id      TEXT NOT NULL,
  set_code         TEXT,
  set_name         TEXT,
  collector_number TEXT,
  rarity           TEXT,
  prices           TEXT,
  released_at      TEXT,
  PRIMARY KEY (oracle_id, scryfall_id)
);

CREATE INDEX idx_printings_oracle ON printings(oracle_id);
-- Printing-level query predicates (set:/rarity:/year) filter on these.
CREATE INDEX idx_printings_set ON printings(set_code);
CREATE INDEX idx_printings_rarity ON printings(rarity);
CREATE INDEX idx_printings_released ON printings(released_at);

-- Exact printing lookups for imports that name (SET) and collector number.
-- The loader stores set_code and collector_number lowercased.
CREATE INDEX idx_printings_set_cn ON printings(set_code, collector_number);
CREATE INDEX idx_printings_scryfall ON printings(scryfall_id);

-- ===== Part 2: app data =====

-- Name lookup for imports: full names, face names ("Fire" for "Fire // Ice") and
-- flavor names, all normalized (lowercase, no accents, straight quotes).
CREATE TABLE card_names (
  name_key   TEXT NOT NULL,
  oracle_id  TEXT NOT NULL,
  kind       TEXT NOT NULL DEFAULT 'name',  -- name | face | flavor
  PRIMARY KEY (name_key, oracle_id)
);

-- Which Scryfall snapshot is loaded, for provenance and freshness.
CREATE TABLE catalog_snapshots (
  id                TEXT PRIMARY KEY,       -- e.g. "scryfall-2026-11-28"
  source            TEXT NOT NULL,          -- "scryfall:oracle_cards+default_cards"
  source_updated_at TEXT,
  card_count        INTEGER NOT NULL DEFAULT 0,
  printing_count    INTEGER NOT NULL DEFAULT 0,
  card_index_version INTEGER NOT NULL DEFAULT 2,
  loaded_at         TEXT NOT NULL DEFAULT (datetime('now')),
  is_current        INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE decks (
  id               TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  format           TEXT NOT NULL DEFAULT 'commander',
  current_revision INTEGER NOT NULL DEFAULT 0,
  intent           TEXT NOT NULL DEFAULT '{}', -- JSON: goals, protected cards, budget, bracket, notes
  archived         INTEGER NOT NULL DEFAULT 0,
  -- 1 = physically built (sleeved). ManaBox collection exports leave out cards assigned
  -- to decks, so a built deck's cards count as owned on top of the card pools.
  is_built         INTEGER NOT NULL DEFAULT 0,
  created_at       TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at       TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE deck_revisions (
  deck_id          TEXT NOT NULL REFERENCES decks(id) ON DELETE CASCADE,
  revision         INTEGER NOT NULL,
  parent_revision  INTEGER,
  message          TEXT,
  source           TEXT NOT NULL DEFAULT 'import', -- import | proposal
  proposal_id      TEXT,
  snapshot_id      TEXT,
  created_by       TEXT,
  created_at       TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (deck_id, revision)
);

-- No foreign key to cards: the catalog is replaced on refresh, oracle ids are stable.
CREATE TABLE deck_entries (
  deck_id          TEXT NOT NULL,
  revision         INTEGER NOT NULL,
  oracle_id        TEXT NOT NULL,
  zone             TEXT NOT NULL,           -- commander | main | maybe
  qty              INTEGER NOT NULL CHECK (qty > 0),
  set_code         TEXT,
  collector_number TEXT,
  PRIMARY KEY (deck_id, revision, oracle_id, zone),
  FOREIGN KEY (deck_id, revision) REFERENCES deck_revisions(deck_id, revision) ON DELETE CASCADE
);

-- A resolved import held for review before it becomes a deck or revision.
CREATE TABLE import_previews (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL DEFAULT 'deck', -- deck
  deck_name   TEXT,
  deck_id     TEXT,
  payload     TEXT NOT NULL,                -- JSON
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  used_at     TEXT
);

-- Card pools: what you own, split however you like (whole collection, binder, bulk box,
-- wishlist). A pool row is a quantity of one card identity, optionally one printing.
CREATE TABLE pools (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  kind        TEXT NOT NULL DEFAULT 'collection', -- collection | binder | bulk | wishlist | other
  counts_as_owned INTEGER NOT NULL DEFAULT 1,     -- wishlists don't count as owned
  notes       TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE pool_cards (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  pool_id          TEXT NOT NULL REFERENCES pools(id) ON DELETE CASCADE,
  oracle_id        TEXT NOT NULL,
  qty              INTEGER NOT NULL CHECK (qty > 0),
  set_code         TEXT,
  collector_number TEXT,
  finish           TEXT NOT NULL DEFAULT 'nonfoil',
  condition        TEXT,
  language         TEXT,
  purchase_price   REAL,
  location         TEXT
);
CREATE INDEX idx_pool_cards_pool ON pool_cards(pool_id);
CREATE INDEX idx_pool_cards_oracle ON pool_cards(oracle_id);

-- Reviewed change proposals against one base revision.
CREATE TABLE proposals (
  id               TEXT PRIMARY KEY,
  deck_id          TEXT NOT NULL REFERENCES decks(id) ON DELETE CASCADE,
  base_revision    INTEGER NOT NULL,
  title            TEXT,
  rationale        TEXT,
  status           TEXT NOT NULL DEFAULT 'pending', -- pending | applied | rejected
  validation       TEXT NOT NULL DEFAULT '{}',      -- JSON: validation of the resulting list
  created_by       TEXT,
  created_via      TEXT,                            -- web | mcp
  created_at       TEXT NOT NULL DEFAULT (datetime('now')),
  decided_at       TEXT,
  decided_by       TEXT,
  applied_revision INTEGER
);

CREATE TABLE proposal_items (
  proposal_id  TEXT NOT NULL REFERENCES proposals(id) ON DELETE CASCADE,
  action       TEXT NOT NULL,              -- add | cut
  oracle_id    TEXT NOT NULL,
  zone         TEXT NOT NULL DEFAULT 'main',
  qty          INTEGER NOT NULL DEFAULT 1,
  reason       TEXT
);

-- Commander Spellbook combos (variants). Loaded from the Spellbook bulk export.
-- "uses" are specific cards; "requires" are templates (e.g. "a sacrifice outlet") that a
-- deck must satisfy some other way. Both are kept so nothing is silently dropped.
CREATE TABLE combos (
  id            TEXT PRIMARY KEY,           -- Spellbook variant id
  identity      TEXT NOT NULL DEFAULT '',   -- WUBRG letters
  card_count    INTEGER NOT NULL DEFAULT 0, -- number of specific cards
  uses          TEXT NOT NULL DEFAULT '[]', -- JSON [{name, oracle_id, quantity, zones}]
  requires      TEXT NOT NULL DEFAULT '[]', -- JSON [{template, quantity, zones}]
  produces      TEXT NOT NULL DEFAULT '[]', -- JSON ["Infinite mana", "Win the game", ...]
  prerequisites TEXT,
  steps         TEXT,
  mana_needed   TEXT,
  bracket_tag   TEXT,
  popularity    INTEGER,
  is_win        INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE combo_cards (
  combo_id   TEXT NOT NULL REFERENCES combos(id) ON DELETE CASCADE,
  oracle_id  TEXT NOT NULL,
  PRIMARY KEY (combo_id, oracle_id)
);
CREATE INDEX idx_combo_cards_oracle ON combo_cards(oracle_id);

-- Append-only audit log of every mutation.
CREATE TABLE audit_events (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  at      TEXT NOT NULL DEFAULT (datetime('now')),
  actor   TEXT,                             -- email from Cloudflare Access
  client  TEXT,                             -- web | mcp
  action  TEXT NOT NULL,
  target  TEXT,
  detail  TEXT
);
