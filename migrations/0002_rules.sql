-- Comprehensive Rules, Scryfall card rulings, and a small key/value table for catalog metadata.
-- All three are reference data rebuilt by tools/build-catalog.ts; nothing private lives here.

CREATE TABLE rules (
  id       TEXT PRIMARY KEY,          -- "702.124a", "702", "glossary:Partner"
  kind     TEXT NOT NULL,             -- chapter | section | rule | subrule | glossary
  section  TEXT NOT NULL,
  parent   TEXT,
  title    TEXT NOT NULL,
  text     TEXT NOT NULL,
  sort     INTEGER NOT NULL
);
CREATE INDEX rules_parent ON rules(parent);
CREATE INDEX rules_sort ON rules(sort);

CREATE VIRTUAL TABLE rules_fts USING fts5(id UNINDEXED, title, text, tokenize = 'porter unicode61');

CREATE TABLE rulings (
  oracle_id     TEXT NOT NULL,
  published_at  TEXT,
  source        TEXT,
  comment       TEXT NOT NULL
);
CREATE INDEX rulings_oracle ON rulings(oracle_id);

CREATE TABLE catalog_meta (
  key    TEXT PRIMARY KEY,
  value  TEXT
);
