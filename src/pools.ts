// Card pools (what you own, split however you like) with chunked imports and analytics.
import { cardsByIds, getCard, searchCards, type SearchOptions } from "./catalog.js";
import { deckCombos } from "./combos.js";
import { parseCardPool } from "./poolparse.js";
import { resolveLines, suggestionsFor } from "./resolve.js";
import { audit, type Ctx } from "./decks.js";
import { chunk, colorString, newId, UserError } from "./util.js";

const POOL_KINDS = ["collection", "binder", "bulk", "wishlist", "other"] as const;
type PoolKind = (typeof POOL_KINDS)[number];

/** Upper bound for one import call; the web UI splits bigger files into chunks. */
export const MAX_POOL_CHUNK_ROWS = 2500;

export async function listPools(ctx: Ctx) {
  const { results } = await ctx.db
    .prepare(
      `SELECT p.id, p.name, p.kind, p.counts_as_owned, p.notes, p.updated_at,
        (SELECT COALESCE(SUM(qty),0) FROM pool_cards WHERE pool_id = p.id) AS total_cards,
        (SELECT COUNT(DISTINCT oracle_id) FROM pool_cards WHERE pool_id = p.id) AS unique_cards
       FROM pools p ORDER BY p.updated_at DESC`,
    )
    .all();
  return { pools: results ?? [] };
}

async function poolRow(ctx: Ctx, id: string) {
  const p = await ctx.db.prepare(`SELECT * FROM pools WHERE id = ?`).bind(id).first<{ id: string; name: string; kind: string; counts_as_owned: number }>();
  if (!p) throw new UserError("No such card pool.", 404);
  return p;
}

export async function createPool(ctx: Ctx, input: { name: string; kind?: string; counts_as_owned?: boolean; notes?: string }) {
  const name = String(input.name ?? "").trim();
  if (!name) throw new UserError("Give the pool a name.");
  const kind: PoolKind = (POOL_KINDS as readonly string[]).includes(input.kind ?? "") ? (input.kind as PoolKind) : "collection";
  const owned = input.counts_as_owned ?? kind !== "wishlist";
  const id = newId("pool");
  await ctx.db.prepare(`INSERT INTO pools (id, name, kind, counts_as_owned, notes) VALUES (?, ?, ?, ?, ?)`).bind(id, name.slice(0, 200), kind, owned ? 1 : 0, input.notes?.slice(0, 2000) ?? null).run();
  await audit(ctx, "pool.create", id, { name, kind, counts_as_owned: owned });
  return { pool_id: id, name, kind, counts_as_owned: owned };
}

export async function updatePool(ctx: Ctx, id: string, patch: { name?: string; kind?: string; counts_as_owned?: boolean; notes?: string }) {
  await poolRow(ctx, id);
  const sets: string[] = [];
  const args: unknown[] = [];
  if (patch.name !== undefined) {
    if (!patch.name.trim()) throw new UserError("Name can't be empty.");
    sets.push("name = ?");
    args.push(patch.name.trim().slice(0, 200));
  }
  if (patch.kind !== undefined) {
    if (!(POOL_KINDS as readonly string[]).includes(patch.kind)) throw new UserError(`Kind must be one of ${POOL_KINDS.join(", ")}.`);
    sets.push("kind = ?");
    args.push(patch.kind);
  }
  if (patch.counts_as_owned !== undefined) {
    sets.push("counts_as_owned = ?");
    args.push(patch.counts_as_owned ? 1 : 0);
  }
  if (patch.notes !== undefined) {
    sets.push("notes = ?");
    args.push(patch.notes.slice(0, 2000));
  }
  if (!sets.length) throw new UserError("Nothing to change.");
  await ctx.db.prepare(`UPDATE pools SET ${sets.join(", ")}, updated_at = datetime('now') WHERE id = ?`).bind(...args, id).run();
  await audit(ctx, "pool.update", id, patch);
  return poolRow(ctx, id);
}

/** Deleting a pool removes its cards. The caller must pass confirm: true. */
export async function deletePool(ctx: Ctx, id: string, confirm: boolean) {
  const p = await poolRow(ctx, id);
  if (!confirm) throw new UserError(`Deleting "${p.name}" removes all its cards and can't be undone. Send confirm: true to go ahead.`);
  await ctx.db.batch([
    ctx.db.prepare(`DELETE FROM pool_cards WHERE pool_id = ?`).bind(id),
    ctx.db.prepare(`DELETE FROM pools WHERE id = ?`).bind(id),
    ctx.db.prepare(`INSERT INTO audit_events (actor, client, action, target, detail) VALUES (?, ?, 'pool.delete', ?, ?)`).bind(ctx.actor, ctx.client, id, JSON.stringify({ name: p.name })),
  ]);
  return { deleted: true, pool_id: id };
}

/**
 * Import one chunk of a pool file. mode "replace" clears the pool first (send it with the
 * first chunk only); "append" adds rows. Returns what resolved and what didn't.
 */
export async function importPoolChunk(ctx: Ctx, input: { pool_id: string; text: string; mode?: "append" | "replace"; header?: string }) {
  await poolRow(ctx, input.pool_id);
  if (!input.text?.trim()) throw new UserError("The upload is empty.");
  // Chunks after the first carry no CSV header; the client resends it via `header`.
  const text = input.header ? `${input.header}\n${input.text}` : input.text;
  const parsed = parseCardPool(text);
  if (parsed.rows.length > MAX_POOL_CHUNK_ROWS) throw new UserError(`Send at most ${MAX_POOL_CHUNK_ROWS} rows per request; the web uploader splits files for you.`, 413);
  const res = await resolveLines(ctx.db, parsed.rows.map((r) => ({ name: r.name, set: r.set, number: r.number, scryfall_id: r.scryfall_id })));
  const good: { oracle_id: string; qty: number; set: string | null; number: string | null; finish: string; condition: string | null; language: string | null; price: number | null }[] = [];
  const unresolved: { lineNo: number; name: string }[] = [];
  const warnings: { lineNo: number; warning: string }[] = [];
  parsed.rows.forEach((r, i) => {
    const x = res[i]!;
    if (x.warning) warnings.push({ lineNo: r.lineNo, warning: x.warning });
    if (!x.oracle_id) unresolved.push({ lineNo: r.lineNo, name: r.name });
    else good.push({ oracle_id: x.oracle_id, qty: r.qty, set: r.set?.toLowerCase() ?? null, number: r.number?.toLowerCase() ?? null, finish: r.finish, condition: r.condition, language: r.language, price: r.purchase_price });
  });
  const stmts: D1PreparedStatement[] = [];
  if (input.mode === "replace") stmts.push(ctx.db.prepare(`DELETE FROM pool_cards WHERE pool_id = ?`).bind(input.pool_id));
  // 9 params per row; D1 allows 100 bound parameters per statement.
  for (const part of chunk(good, 11)) {
    stmts.push(
      ctx.db
        .prepare(`INSERT INTO pool_cards (pool_id, oracle_id, qty, set_code, collector_number, finish, condition, language, purchase_price) VALUES ${part.map(() => "(?,?,?,?,?,?,?,?,?)").join(",")}`)
        .bind(...part.flatMap((g) => [input.pool_id, g.oracle_id, g.qty, g.set, g.number, g.finish, g.condition, g.language, g.price])),
    );
  }
  stmts.push(ctx.db.prepare(`UPDATE pools SET updated_at = datetime('now') WHERE id = ?`).bind(input.pool_id));
  stmts.push(
    ctx.db
      .prepare(`INSERT INTO audit_events (actor, client, action, target, detail) VALUES (?, ?, 'pool.import', ?, ?)`)
      .bind(ctx.actor, ctx.client, input.pool_id, JSON.stringify({ mode: input.mode ?? "append", format: parsed.format, rows: parsed.rows.length, resolved: good.length, unresolved: unresolved.length })),
  );
  await ctx.db.batch(stmts);
  return {
    pool_id: input.pool_id,
    format: parsed.format,
    rows_read: parsed.rows.length,
    rows_imported: good.length,
    copies_imported: good.reduce((n, g) => n + g.qty, 0),
    unresolved,
    suggestions: await suggestionsFor(ctx.db, unresolved.map((u) => u.name), 15),
    skipped: parsed.skipped.slice(0, 50),
    warnings: warnings.slice(0, 50),
  };
}

function poolFilter(poolIds: readonly string[] | undefined) {
  if (poolIds?.length) return { sql: `pc.pool_id IN (SELECT value FROM json_each(?))`, args: [JSON.stringify(poolIds)] };
  return { sql: `pc.pool_id IN (SELECT id FROM pools WHERE counts_as_owned = 1)`, args: [] as string[] };
}

/** Analytics over pools (default: everything that counts as owned). */
export async function poolStats(ctx: Ctx, poolIds?: string[]) {
  const f = poolFilter(poolIds);
  const base = `FROM pool_cards pc JOIN cards c ON c.oracle_id = pc.oracle_id WHERE ${f.sql}`;
  const q = <T>(sql: string) => ctx.db.prepare(sql).bind(...f.args).all<T>().then((r) => r.results ?? []);
  const [totals] = await q<{ copies: number; unique_cards: number; value_usd: number }>(
    `SELECT COALESCE(SUM(pc.qty),0) AS copies, COUNT(DISTINCT pc.oracle_id) AS unique_cards, ROUND(COALESCE(SUM(pc.qty * c.price_usd),0), 2) AS value_usd ${base}`,
  );
  const byIdentity = await q<{ color_identity: string; unique_cards: number; copies: number }>(
    `SELECT c.color_identity, COUNT(DISTINCT pc.oracle_id) AS unique_cards, SUM(pc.qty) AS copies ${base} GROUP BY c.color_identity ORDER BY unique_cards DESC`,
  );
  const byType = await q<{ type: string; unique_cards: number }>(
    `SELECT CASE
        WHEN c.type_line LIKE '%Land%' THEN 'Land' WHEN c.type_line LIKE '%Creature%' THEN 'Creature'
        WHEN c.type_line LIKE '%Planeswalker%' THEN 'Planeswalker' WHEN c.type_line LIKE '%Battle%' THEN 'Battle'
        WHEN c.type_line LIKE '%Artifact%' THEN 'Artifact' WHEN c.type_line LIKE '%Enchantment%' THEN 'Enchantment'
        WHEN c.type_line LIKE '%Instant%' THEN 'Instant' WHEN c.type_line LIKE '%Sorcery%' THEN 'Sorcery' ELSE 'Other' END AS type,
       COUNT(DISTINCT pc.oracle_id) AS unique_cards ${base} GROUP BY type ORDER BY unique_cards DESC`,
  );
  const byMv = await q<{ mv: number; unique_cards: number }>(
    `SELECT MIN(CAST(c.mv AS INTEGER), 7) AS mv, COUNT(DISTINCT pc.oracle_id) AS unique_cards ${base} AND c.type_line NOT LIKE '%Land%' GROUP BY 1 ORDER BY 1`,
  );
  const topValue = await q<{ oracle_id: string; name: string; qty: number; price_usd: number }>(
    `SELECT c.oracle_id, c.name, SUM(pc.qty) AS qty, c.price_usd ${base} AND c.price_usd IS NOT NULL GROUP BY c.oracle_id ORDER BY c.price_usd DESC LIMIT 25`,
  );
  const gameChangers = await q<{ name: string; qty: number }>(`SELECT c.name, SUM(pc.qty) AS qty ${base} AND c.is_game_changer = 1 GROUP BY c.oracle_id ORDER BY c.name`);
  const commanders = await q<{ oracle_id: string; name: string; color_identity: string }>(
    `SELECT DISTINCT c.oracle_id, c.name, c.color_identity ${base} AND c.is_commander_eligible = 1 AND c.legalities_commander = 'legal' ORDER BY c.name LIMIT 500`,
  );
  const notLegal = await q<{ name: string }>(`SELECT DISTINCT c.name ${base} AND c.legalities_commander != 'legal' ORDER BY c.name LIMIT 100`);
  return {
    scope: poolIds?.length ? { pool_ids: poolIds } : { note: "All pools that count as owned (decks marked built are not included here)." },
    totals: totals ?? { copies: 0, unique_cards: 0, value_usd: 0 },
    by_color_identity: byIdentity.map((r) => ({ ...r, color_identity: r.color_identity || "C" })),
    by_type: byType,
    nonland_by_mana_value: byMv.map((r) => ({ mv: r.mv >= 7 ? "7+" : String(r.mv), unique_cards: r.unique_cards })),
    most_valuable: topValue,
    game_changers: gameChangers,
    commander_candidates: { count: commanders.length, cards: commanders },
    not_commander_legal: notLegal.map((r) => r.name),
    price_note: "Values use one representative Scryfall USD price per card, not your exact printing or condition.",
  };
}

/** Scryfall-syntax search inside pools (default: owned pools). */
export async function searchPool(ctx: Ctx, query: string, opts: SearchOptions & { poolIds?: string[] } = {}) {
  if (opts.poolIds?.length) {
    for (const id of opts.poolIds) await poolRow(ctx, id);
    return searchCards(ctx.db, query, opts);
  }
  return searchCards(ctx.db, query, { ...opts, ownedOnly: true });
}

/**
 * How well your pool supports a commander: owned cards inside its color identity,
 * broken down by role, plus near-complete combos you could assemble.
 */
export async function poolFitsCommander(ctx: Ctx, commander: string, poolIds?: string[]) {
  const card = await getCard(ctx.db, commander);
  if (!card) throw new UserError(`Couldn't find a card called "${commander}".`, 404);
  const identity = colorString(card.color_identity);
  const idQuery = identity ? `id<=${identity.toLowerCase()}` : "id:c";
  const f = poolFilter(poolIds);
  const { results } = await ctx.db
    .prepare(`SELECT DISTINCT pc.oracle_id FROM pool_cards pc WHERE ${f.sql}`)
    .bind(...f.args)
    .all<{ oracle_id: string }>();
  const ownedIds = (results ?? []).map((r) => r.oracle_id);
  const cards = await cardsByIds(ctx.db, ownedIds);
  const fits = [...cards.values()].filter((c) => c.legalities?.commander === "legal" && [...colorString(c.color_identity)].every((x) => identity.includes(x)) && c.oracle_id !== card.oracle_id);
  const roles: Record<string, number> = {};
  for (const c of fits) for (const r of c.roles ?? []) roles[r] = (roles[r] ?? 0) + 1;
  const lands = fits.filter((c) => /\bLand\b/.test(c.type_line)).length;
  const combos = await deckCombos(ctx.db, [card.oracle_id, ...fits.map((c) => c.oracle_id)], { identity, nearMissLimit: 15 });
  return {
    commander: card.name,
    color_identity: identity || "C",
    search_hint: `Use pool search with "${idQuery}" to browse these cards.`,
    owned_cards_in_identity: fits.length,
    lands_in_identity: lands,
    nonlands_in_identity: fits.length - lands,
    by_role: Object.fromEntries(Object.entries(roles).sort((a, b) => b[1] - a[1])),
    combos,
    note: "Role labels are heuristics from Oracle text. Enough cards to build is roughly 99 minus basics, so 60+ nonland fits is a comfortable start.",
  };
}

