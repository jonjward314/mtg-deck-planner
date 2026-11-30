// Card catalog on D1: lookups by id, name and Scryfall printing id, and Scryfall-syntax
// search compiled by the vendored mtg-edh-mcp query compiler.
import { catalogMeta, rulingsFor } from "./rules.js";
import type { Card, Printing } from "../vendor/mtg-edh-mcp/src/types/index.js";
import { StructuredError } from "../vendor/mtg-edh-mcp/src/types/index.js";
import { parseQuery } from "../vendor/mtg-edh-mcp/src/query/index.js";
import { compileNode, orderClause, clampLimit } from "../vendor/mtg-edh-mcp/src/index/queryEval.js";
import { chunk, nameKey, UserError } from "./util.js";

export type { Card };

/**
 * Owned quantity of cards.oracle_id: copies in pools that count as owned (not wishlists)
 * plus copies in decks marked as built (ManaBox exports leave out deck-assigned cards).
 */
export const OWNED_QTY_SQL = `((SELECT COALESCE(SUM(pc.qty),0) FROM pool_cards pc JOIN pools p ON p.id = pc.pool_id
    WHERE pc.oracle_id = cards.oracle_id AND p.counts_as_owned = 1)
  + (SELECT COALESCE(SUM(de.qty),0) FROM deck_entries de JOIN decks d ON d.id = de.deck_id AND de.revision = d.current_revision
    WHERE de.oracle_id = cards.oracle_id AND d.is_built = 1 AND d.archived = 0 AND de.zone IN ('commander','main')))`;

/** Oracle ids you own at all (pools that count as owned, plus built decks). */
export const OWNED_IDS_SQL = `SELECT pc.oracle_id FROM pool_cards pc JOIN pools p ON p.id = pc.pool_id WHERE p.counts_as_owned = 1
  UNION SELECT de.oracle_id FROM deck_entries de JOIN decks d ON d.id = de.deck_id AND de.revision = d.current_revision
    WHERE d.is_built = 1 AND d.archived = 0 AND de.zone IN ('commander','main')`;

function hydrate(json: string): Card {
  const card = JSON.parse(json) as Card;
  return { ...card, printings: card.printings ?? [] };
}

/**
 * A Scryfall printing id to picture each deck entry with: the printing the list named,
 * otherwise a recent ordinary paper one. Keyed by oracle id, set and collector number.
 */
export async function imageIds(db: D1Database, entries: readonly { oracle_id: string; set_code: string | null; collector_number: string | null }[]): Promise<(string | null)[]> {
  const wanted = entries.map((e) => [e.oracle_id, e.set_code?.toLowerCase() ?? "", e.collector_number?.toLowerCase() ?? ""]);
  // One query whatever the deck size (D1 allows only 100 bound parameters).
  const { results } = await db
    .prepare(
      `WITH want AS (
         SELECT key AS i, json_extract(value, '$[0]') AS oid, json_extract(value, '$[1]') AS sc, json_extract(value, '$[2]') AS cn FROM json_each(?)
       ), ranked AS (
         SELECT want.i, p.scryfall_id, ROW_NUMBER() OVER (PARTITION BY want.i ORDER BY
           (p.set_code = want.sc AND p.collector_number = want.cn) DESC,
           (p.set_code = want.sc) DESC,
           json_extract(p.prices, '$.usd') IS NULL,
           COALESCE(p.released_at > date('now'), 0),
           p.set_code IN ('sld', 'plst') OR length(p.set_code) <> 3,
           p.collector_number GLOB '*[^0-9]*',
           p.released_at DESC,
           CAST(p.collector_number AS INTEGER),
           p.scryfall_id) AS n
         FROM want JOIN printings p ON p.oracle_id = want.oid
       )
       SELECT i, scryfall_id FROM ranked WHERE n = 1`,
    )
    .bind(JSON.stringify(wanted))
    .all<{ i: number; scryfall_id: string }>();
  const found = new Map((results ?? []).map((r) => [r.i, r.scryfall_id]));
  return entries.map((_, i) => found.get(i) ?? null);
}

/**
 * The printing you actually have of each card, from the pools being searched, else from a
 * built deck. Cards you don't own are absent.
 */
async function ownedPrintings(db: D1Database, oracleIds: readonly string[], poolIds: readonly string[]) {
  const { results } = await db
    .prepare(
      `SELECT oracle_id, set_code, collector_number FROM (
         SELECT pc.oracle_id, pc.set_code, pc.collector_number, 0 AS source, pc.id AS seq
           FROM pool_cards pc JOIN pools p ON p.id = pc.pool_id
          WHERE CASE WHEN ?2 = '[]' THEN p.counts_as_owned = 1 ELSE p.id IN (SELECT value FROM json_each(?2)) END
         UNION ALL
         SELECT de.oracle_id, de.set_code, de.collector_number, 1, 0
           FROM deck_entries de JOIN decks d ON d.id = de.deck_id AND de.revision = d.current_revision
          WHERE ?2 = '[]' AND d.is_built = 1 AND d.archived = 0 AND de.zone IN ('commander','main')
       ) WHERE set_code IS NOT NULL AND oracle_id IN (SELECT value FROM json_each(?1))
       ORDER BY source, seq`,
    )
    .bind(JSON.stringify(oracleIds), JSON.stringify(poolIds))
    .all<{ oracle_id: string; set_code: string; collector_number: string | null }>();
  const first = new Map<string, { set_code: string; collector_number: string | null }>();
  for (const r of results ?? []) if (!first.has(r.oracle_id)) first.set(r.oracle_id, r);
  return first;
}

export async function cardsByIds(db: D1Database, ids: readonly string[]): Promise<Map<string, Card>> {
  const map = new Map<string, Card>();
  // json_each keeps this to one query regardless of D1's 100-bound-parameter limit.
  for (const part of chunk([...new Set(ids)], 500)) {
    const { results } = await db
      .prepare(`SELECT oracle_id, card FROM cards WHERE oracle_id IN (SELECT value FROM json_each(?))`)
      .bind(JSON.stringify(part))
      .all<{ oracle_id: string; card: string }>();
    for (const r of results ?? []) map.set(r.oracle_id, hydrate(r.card));
  }
  return map;
}

/** Resolve names (full, face or flavor names) to oracle ids. Key: nameKey(input). */
export async function resolveNames(db: D1Database, names: readonly string[]): Promise<Map<string, string>> {
  const keys = [...new Set(names.map(nameKey).filter(Boolean))];
  const found = new Map<string, string>();
  for (const part of chunk(keys, 500)) {
    const { results } = await db
      .prepare(
        `SELECT name_key, oracle_id, kind FROM card_names WHERE name_key IN (SELECT value FROM json_each(?))
         ORDER BY CASE kind WHEN 'name' THEN 0 WHEN 'face' THEN 1 ELSE 2 END`,
      )
      .bind(JSON.stringify(part))
      .all<{ name_key: string; oracle_id: string }>();
    for (const r of results ?? []) if (!found.has(r.name_key)) found.set(r.name_key, r.oracle_id);
  }
  return found;
}

/** Resolve Scryfall printing ids (from CSV exports) to oracle ids. */
export async function resolveScryfallIds(db: D1Database, ids: readonly string[]): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  for (const part of chunk([...new Set(ids.filter(Boolean))], 500)) {
    const { results } = await db
      .prepare(`SELECT scryfall_id, oracle_id FROM printings WHERE scryfall_id IN (SELECT value FROM json_each(?))`)
      .bind(JSON.stringify(part))
      .all<{ scryfall_id: string; oracle_id: string }>();
    for (const r of results ?? []) found.set(r.scryfall_id, r.oracle_id);
  }
  return found;
}

/** Resolve (set code, collector number) pairs to oracle ids. Key: "set:number" lowercased (the loader stores both lowercased). */
export async function resolvePrintings(db: D1Database, pairs: readonly { set: string; number: string }[]): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const keys = [...new Set(pairs.map((p) => `${p.set.toLowerCase()}:${p.number.toLowerCase()}`))];
  for (const part of chunk(keys, 500)) {
    const { results } = await db
      .prepare(
        `SELECT set_code || ':' || collector_number AS k, oracle_id FROM printings
         WHERE (set_code, collector_number) IN (
           SELECT substr(value, 1, instr(value, ':') - 1), substr(value, instr(value, ':') + 1) FROM json_each(?))`,
      )
      .bind(JSON.stringify(part))
      .all<{ k: string; oracle_id: string }>();
    for (const r of results ?? []) if (!found.has(r.k)) found.set(r.k, r.oracle_id);
  }
  return found;
}

/** Closest names for an unresolved line (prefix match on the normalized name). */
export async function suggestNames(db: D1Database, name: string, limit = 3): Promise<string[]> {
  const key = nameKey(name);
  if (key.length < 3) return [];
  const { results } = await db
    .prepare(
      `SELECT DISTINCT c.name FROM card_names n JOIN cards c ON c.oracle_id = n.oracle_id
       WHERE n.name_key LIKE ? ORDER BY length(n.name_key) LIMIT ?`,
    )
    .bind(key.slice(0, Math.max(3, Math.floor(key.length * 0.6))) + "%", limit)
    .all<{ name: string }>();
  return (results ?? []).map((r) => r.name);
}

export async function getCard(db: D1Database, idOrName: string): Promise<(Card & { owned: number; rulings: { date: string | null; source: string | null; text: string }[] }) | null> {
  let id: string | undefined = idOrName;
  let row = await db.prepare(`SELECT card, ${OWNED_QTY_SQL} AS owned FROM cards WHERE oracle_id = ?`).bind(id).first<{ card: string; owned: number }>();
  if (!row) {
    id = (await resolveNames(db, [idOrName])).get(nameKey(idOrName));
    if (!id) return null;
    row = await db.prepare(`SELECT card, ${OWNED_QTY_SQL} AS owned FROM cards WHERE oracle_id = ?`).bind(id).first<{ card: string; owned: number }>();
    if (!row) return null;
  }
  const card = hydrate(row.card);
  const { results } = await db
    .prepare(`SELECT scryfall_id, set_code, set_name, collector_number, rarity, prices, released_at FROM printings WHERE oracle_id = ? ORDER BY released_at DESC LIMIT 40`)
    .bind(card.oracle_id)
    .all<{ scryfall_id: string; set_code: string; set_name: string; collector_number: string; rarity: string; prices: string; released_at: string | null }>();
  const printings: Printing[] = (results ?? []).map((p) => ({
    scryfall_id: p.scryfall_id,
    set: p.set_code,
    set_name: p.set_name,
    collector_number: p.collector_number,
    rarity: p.rarity,
    prices: JSON.parse(p.prices || "{}"),
    released_at: p.released_at ?? undefined,
  }));
  return { ...card, printings, owned: row.owned, rulings: await rulingsFor(db, card.oracle_id) };
}

export interface SearchOptions {
  order?: string;
  descending?: boolean;
  /** Partial card name: every word must appear, so "rhystic stu" finds Rhystic Study. */
  name?: string;
  limit?: number;
  offset?: number;
  /** Only cards in these pools. */
  poolIds?: readonly string[];
  /** Only cards in any pool that counts as owned. */
  ownedOnly?: boolean;
  /** Only Commander-legal cards (default true). */
  legalOnly?: boolean;
}

export interface SearchRow {
  oracle_id: string;
  name: string;
  mana_cost: string;
  mv: number;
  type_line: string;
  color_identity: string;
  price_usd: number | null;
  game_changer: boolean;
  owned: number;
  in_pools?: number;
  image_id?: string | null;
}

/** Compile a Scryfall-syntax query ("t:creature id<=ub o:draw mv<=3") to a WHERE clause. */
export function compileQuery(query: string): { sql: string; params: (string | number)[] } {
  const q = query.trim();
  if (!q) return { sql: "1=1", params: [] };
  try {
    const where = compileNode(parseQuery(q));
    if (where.sql.includes("REGEXP")) throw new UserError("Regular-expression searches (/.../) aren't supported on the hosted card index yet.");
    return where;
  } catch (e) {
    if (e instanceof StructuredError) throw new UserError(`Search query problem: ${e.message}`, 400, e.details);
    throw e;
  }
}

export async function searchCards(db: D1Database, query: string, opts: SearchOptions = {}) {
  const where = compileQuery(query);
  let sql = `(${where.sql})`;
  const params: (string | number)[] = [...where.params];
  for (const word of (opts.name ?? "").split(/\s+/).map(nameKey).filter(Boolean).slice(0, 8)) {
    // card_names also holds face and flavor names, accent-free.
    sql += ` AND oracle_id IN (SELECT oracle_id FROM card_names WHERE name_key LIKE ? ESCAPE '\\')`;
    params.push(`%${word.replace(/[\\%_]/g, "\\$&")}%`);
  }
  if (opts.legalOnly !== false) sql += ` AND legalities_commander = 'legal'`;
  if (opts.poolIds && opts.poolIds.length) {
    sql += ` AND oracle_id IN (SELECT oracle_id FROM pool_cards WHERE pool_id IN (${opts.poolIds.map(() => "?").join(",")}))`;
    params.push(...opts.poolIds);
  } else if (opts.ownedOnly) {
    sql += ` AND oracle_id IN (${OWNED_IDS_SQL})`;
  }
  const limit = clampLimit(opts.limit ?? 25);
  const offset = Math.max(0, Math.trunc(opts.offset ?? 0));
  let order: string;
  try {
    // "owned" sorts by how many copies you have (in the chosen pools, if any).
    order = opts.order === "owned" ? "ORDER BY name ASC, oracle_id ASC" : orderClause(opts.order);
    if (opts.descending) order = order.replace(" ASC,", " DESC,");
    if (opts.order === "owned") order = `ORDER BY ${opts.poolIds?.length ? "in_pools" : "owned"} ${opts.descending ? "DESC" : "ASC"}, name ASC, oracle_id ASC`;
    // Unpriced cards go last whichever way price is sorted.
    if (opts.order === "price") order = order.replace("ORDER BY ", "ORDER BY price_usd IS NULL, ");
  } catch (e) {
    if (e instanceof StructuredError) throw new UserError(e.message);
    throw e;
  }
  const total = await db.prepare(`SELECT count(*) AS n FROM cards WHERE ${sql}`).bind(...params).first<{ n: number }>();
  const poolQty = opts.poolIds?.length
    ? `, (SELECT COALESCE(SUM(qty),0) FROM pool_cards WHERE oracle_id = cards.oracle_id AND pool_id IN (${opts.poolIds.map(() => "?").join(",")})) AS in_pools`
    : "";
  const { results } = await db
    .prepare(
      `SELECT oracle_id, name, mv, type_line, color_identity, price_usd, is_game_changer,
         json_extract(card, '$.mana_cost') AS mana_cost, ${OWNED_QTY_SQL} AS owned ${poolQty}
       FROM cards WHERE ${sql} ${order} LIMIT ? OFFSET ?`,
    )
    .bind(...(opts.poolIds?.length ? opts.poolIds : []), ...params, limit, offset)
    .all<Omit<SearchRow, "game_changer"> & { is_game_changer: number }>();
  const mine = await ownedPrintings(db, (results ?? []).map((r) => r.oracle_id), opts.poolIds ?? []);
  const images = await imageIds(db, (results ?? []).map((r) => ({ oracle_id: r.oracle_id, set_code: mine.get(r.oracle_id)?.set_code ?? null, collector_number: mine.get(r.oracle_id)?.collector_number ?? null })));
  const rows: SearchRow[] = (results ?? []).map(({ is_game_changer, ...r }, i) => ({ ...r, game_changer: is_game_changer === 1, image_id: images[i] }));
  return {
    total: total?.n ?? 0,
    results: rows,
    next_offset: offset + rows.length < (total?.n ?? 0) ? offset + limit : null,
  };
}

export async function catalogStatus(db: D1Database) {
  const snapshot = await db.prepare(`SELECT * FROM catalog_snapshots WHERE is_current = 1 ORDER BY loaded_at DESC LIMIT 1`).first();
  const cards = await db.prepare(`SELECT COUNT(*) AS n FROM cards`).first<{ n: number }>();
  const meta = await catalogMeta(db);
  return {
    snapshot: snapshot ?? null,
    cards: cards?.n ?? 0,
    rules_effective: meta.rules_effective || null,
    rules: Number(meta.rules_count ?? 0),
    rulings: Number(meta.rulings_count ?? 0),
    combos: Number(meta.combos_count ?? 0),
    built_at: meta.built_at ?? null,
    ready: (cards?.n ?? 0) > 0,
    attribution: "Card data and rulings from Scryfall (scryfall.com). Combos from Commander Spellbook (commanderspellbook.com). Comprehensive Rules from Wizards of the Coast. Magic: The Gathering is (c) Wizards of the Coast. This is an unofficial private tool.",
  };
}
