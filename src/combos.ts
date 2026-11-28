// Commander Spellbook combos present in (or one card away from) a set of cards.
// "requires" templates (e.g. "a sacrifice outlet") are shown, never treated as satisfied.

export interface ComboHit {
  id: string;
  cards: string[];
  missing: string[];
  requires: { template: string; quantity?: number }[];
  produces: string[];
  identity: string;
  is_win: boolean;
  bracket_tag: string | null;
  popularity: number | null;
}

interface ComboRow {
  id: string;
  identity: string;
  card_count: number;
  uses: string;
  requires: string;
  produces: string;
  bracket_tag: string | null;
  popularity: number | null;
  is_win: number;
  present: number;
}

/**
 * Complete combos (every specific card present) and near misses (exactly one missing),
 * limited to combos whose color identity fits `identity` when given.
 */
export async function deckCombos(db: D1Database, oracleIds: readonly string[], opts: { identity?: string; nearMissLimit?: number } = {}) {
  const ids = [...new Set(oracleIds)];
  if (!ids.length) return { complete: [], near_miss: [], source: SOURCE };
  const { results } = await db
    .prepare(
      `SELECT c.id, c.identity, c.card_count, c.uses, c.requires, c.produces, c.bracket_tag, c.popularity, c.is_win, h.present
       FROM (SELECT combo_id, COUNT(*) AS present FROM combo_cards WHERE oracle_id IN (SELECT value FROM json_each(?)) GROUP BY combo_id) h
       JOIN combos c ON c.id = h.combo_id
       WHERE h.present >= c.card_count - 1 AND c.card_count > 0
       ORDER BY (c.card_count - h.present), c.is_win DESC, COALESCE(c.popularity, 0) DESC
       LIMIT 400`,
    )
    .bind(JSON.stringify(ids))
    .all<ComboRow>();
  const have = new Set(ids);
  const fits = (ci: string) => !opts.identity || [...ci].every((c) => opts.identity!.includes(c));
  const complete: ComboHit[] = [];
  const near: ComboHit[] = [];
  for (const r of results ?? []) {
    if (!fits(r.identity)) continue;
    const uses = JSON.parse(r.uses || "[]") as { name: string; oracle_id?: string }[];
    const hit: ComboHit = {
      id: r.id,
      cards: uses.filter((u) => u.oracle_id && have.has(u.oracle_id)).map((u) => u.name),
      missing: uses.filter((u) => !u.oracle_id || !have.has(u.oracle_id)).map((u) => u.name),
      requires: JSON.parse(r.requires || "[]"),
      produces: JSON.parse(r.produces || "[]"),
      identity: r.identity,
      is_win: r.is_win === 1,
      bracket_tag: r.bracket_tag,
      popularity: r.popularity,
    };
    if (hit.missing.length === 0) complete.push(hit);
    else if (near.length < (opts.nearMissLimit ?? 25)) near.push(hit);
  }
  return { complete, near_miss: near, source: SOURCE };
}

const SOURCE = "Commander Spellbook variants (commanderspellbook.com). 'requires' lists templates the deck must cover some other way.";
