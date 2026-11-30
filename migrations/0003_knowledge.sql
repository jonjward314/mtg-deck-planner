-- What we've learned about a deck and why, kept apart from what it contains (revisions)
-- and what might change (proposals). Both tables are history: a correction adds a row and
-- marks the old one superseded, so nothing an earlier session found is overwritten.

CREATE TABLE deck_notes (
  id            TEXT PRIMARY KEY,
  deck_id       TEXT NOT NULL REFERENCES decks(id) ON DELETE CASCADE,
  revision      INTEGER NOT NULL,           -- deck revision the note was written against
  kind          TEXT NOT NULL,              -- observation | decision | rejected | question
  title         TEXT NOT NULL,
  body          TEXT NOT NULL DEFAULT '',
  cards         TEXT NOT NULL DEFAULT '[]', -- JSON [oracle_id]
  tags          TEXT NOT NULL DEFAULT '[]', -- JSON [string], lowercased
  status        TEXT NOT NULL DEFAULT 'active', -- active | superseded | retracted
  supersedes    TEXT,                       -- id of the note this one corrects
  change_reason TEXT,                       -- why it corrects or retracts
  created_by    TEXT,
  created_via   TEXT,                       -- web | mcp
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_deck_notes_deck ON deck_notes(deck_id, status);

-- Structured analysis results. metrics is computed by this app for the revision;
-- summary and findings are whatever the author concluded.
CREATE TABLE deck_analyses (
  id          TEXT PRIMARY KEY,
  deck_id     TEXT NOT NULL REFERENCES decks(id) ON DELETE CASCADE,
  revision    INTEGER NOT NULL,
  kind        TEXT NOT NULL DEFAULT 'general', -- e.g. general | mana | power | combo
  title       TEXT NOT NULL,
  summary     TEXT NOT NULL DEFAULT '',
  findings    TEXT NOT NULL DEFAULT '{}',      -- JSON object from the author
  metrics     TEXT NOT NULL DEFAULT '{}',      -- JSON computed by the app
  created_by  TEXT,
  created_via TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_deck_analyses_deck ON deck_analyses(deck_id, revision);
