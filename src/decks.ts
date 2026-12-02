// Decks: import preview -> commit, immutable revisions, reviewed proposals, export.
import type { Card } from "../vendor/mtg-edh-mcp/src/types/index.js";
import { cardsByIds, OWNED_QTY_SQL, resolveNames, imageIds } from "./catalog.js";
import { parseDecklist, formatDecklist, type LineReport } from "./decklist.js";
import { resolveLines, suggestionsFor } from "./resolve.js";
import { analyze, validate, type Entry } from "./analysis.js";
import { deckCombos } from "./combos.js";
import { assessStrategy } from "./strategy.js";
import { chunk, nameKey, newId, UserError, type Zone, ZONES } from "./util.js";

export interface Ctx {
  db: D1Database;
  actor: string;
  client: "web" | "mcp";
}

export async function audit(ctx: Ctx, action: string, target: string, detail?: unknown) {
  await ctx.db
    .prepare(`INSERT INTO audit_events (actor, client, action, target, detail) VALUES (?, ?, ?, ?, ?)`)
    .bind(ctx.actor, ctx.client, action, target, detail === undefined ? null : JSON.stringify(detail))
    .run();
}

function mergeEntries(entries: Entry[]): Entry[] {
  const m = new Map<string, Entry>();
  for (const e of entries) {
    const k = `${e.oracle_id}|${e.zone}`;
    const cur = m.get(k);
    if (cur) cur.qty += e.qty;
    else m.set(k, { ...e });
  }
  return [...m.values()];
}

function entryInserts(db: D1Database, deckId: string, revision: number, entries: (Entry & { set_code?: string | null; collector_number?: string | null })[]) {
  // 7 params per row; D1 allows 100 bound parameters per statement.
  return chunk(entries, 14).map((part) =>
    db
      .prepare(
        `INSERT INTO deck_entries (deck_id, revision, oracle_id, zone, qty, set_code, collector_number) VALUES ${part.map(() => "(?,?,?,?,?,?,?)").join(",")}`,
      )
      .bind(...part.flatMap((e) => [deckId, revision, e.oracle_id, e.zone, e.qty, e.set_code ?? null, e.collector_number ?? null])),
  );
}

// ---------- Import ----------

export interface ImportPreviewPayload {
  deck_name: string;
  deck_id: string | null;
  entries: (Entry & { name: string; set_code: string | null; collector_number: string | null })[];
  unresolved: { lineNo: number; line: string; name: string; suggestions: string[] }[];
  unparsed: LineReport[];
  warnings: { lineNo: number; line: string; warning: string }[];
  commander_note?: string;
}

export async function previewDeckImport(ctx: Ctx, input: { name?: string; text: string; deck_id?: string; commander?: string | string[] }) {
  if (!input.text || !input.text.trim()) throw new UserError("Paste a decklist first.");
  if (input.text.length > 200_000) throw new UserError("That list is too long for one import.");
  if (input.deck_id) {
    const d = await ctx.db.prepare(`SELECT id FROM decks WHERE id = ?`).bind(input.deck_id).first();
    if (!d) throw new UserError("No such deck.", 404);
  }
  const { entries: lines, report } = parseDecklist(input.text);
  if (!lines.length) throw new UserError("No card lines found in that text.");
  const res = await resolveLines(ctx.db, lines.map((l) => ({ name: l.name, set: l.set, number: l.number })));
  const resolved: ImportPreviewPayload["entries"] = [];
  const unresolvedLines: typeof lines = [];
  const warnings: ImportPreviewPayload["warnings"] = [];
  lines.forEach((l, i) => {
    const r = res[i]!;
    if (r.warning) warnings.push({ lineNo: l.lineNo, line: l.line, warning: r.warning });
    if (!r.oracle_id) unresolvedLines.push(l);
    else resolved.push({ oracle_id: r.oracle_id, zone: l.zone, qty: l.quantity, name: l.name, set_code: l.set?.toLowerCase() ?? null, collector_number: l.number?.toLowerCase() ?? null });
  });
  const sugg = await suggestionsFor(ctx.db, unresolvedLines.map((l) => l.name));
  const merged = mergeEntries(resolved).map((e) => ({ ...e, ...(resolved.find((r) => r.oracle_id === e.oracle_id && r.zone === e.zone) ?? {}), qty: e.qty })) as ImportPreviewPayload["entries"];
  const cards = await cardsByIds(ctx.db, merged.map((e) => e.oracle_id));
  for (const e of merged) e.name = cards.get(e.oracle_id)?.name ?? e.name;
  const pick = await pickCommanders(ctx, merged, cards, input.commander);
  const deckName = (input.name && input.name.trim()) || guessDeckName(merged) || "Imported deck";

  const payload: ImportPreviewPayload = {
    deck_name: deckName,
    deck_id: input.deck_id ?? null,
    entries: merged,
    unresolved: unresolvedLines.map((l) => ({ lineNo: l.lineNo, line: l.line, name: l.name, suggestions: sugg[l.name] ?? [] })),
    unparsed: report.filter((r) => r.kind === "unparsed"),
    warnings,
    commander_note: pick.note,
  };
  const id = newId("imp");
  await ctx.db.prepare(`INSERT INTO import_previews (id, kind, deck_name, deck_id, payload) VALUES (?, 'deck', ?, ?, ?)`).bind(id, deckName, input.deck_id ?? null, JSON.stringify(payload)).run();
  const validation = validate(merged, cards);
  return {
    preview_id: id,
    deck_name: deckName,
    importing_into: input.deck_id ?? null,
    lines_read: lines.length,
    cards_resolved: merged.reduce((n, e) => n + e.qty, 0),
    unresolved: payload.unresolved,
    unparsed: payload.unparsed,
    warnings,
    commander_note: pick.note,
    commander_candidates: pick.candidates,
    validation,
    next_step: payload.unresolved.length || payload.unparsed.length
      ? "Some lines did not resolve. Fix them and preview again, or commit to import only the resolved cards."
      : "Everything resolved. Commit this preview to save it.",
  };
}

/**
 * Many app exports (Mythic Tools, plain text) don't mark the commander. Honor an explicit
 * choice; otherwise, for an exactly-100-card list whose first line is commander-eligible,
 * assume that card and say so. Always return the eligible cards so the user can change it.
 */
async function pickCommanders(ctx: Ctx, entries: ImportPreviewPayload["entries"], cards: Map<string, Card>, chosen: string | string[] | undefined) {
  const eligible = (e: { oracle_id: string }) => cards.get(e.oracle_id)?.is_commander_eligible === true;
  const candidates = entries.filter((e) => e.zone !== "maybe" && eligible(e)).map((e) => e.name);
  const wanted = (Array.isArray(chosen) ? chosen : chosen ? [chosen] : []).map((x) => String(x).trim()).filter(Boolean);
  if (wanted.length) {
    const byKey = await resolveNames(ctx.db, wanted);
    const ids = new Set(wanted.map((w) => byKey.get(nameKey(w))).filter(Boolean));
    const missing = wanted.filter((w) => !entries.some((e) => e.oracle_id === byKey.get(nameKey(w))));
    if (missing.length) throw new UserError(`Not in this list: ${missing.join(", ")}.`);
    for (const e of entries) {
      if (ids.has(e.oracle_id)) e.zone = "commander";
      else if (e.zone === "commander") e.zone = "main";
    }
    return { candidates, note: `Commander set to ${wanted.join(" + ")}.` };
  }
  if (entries.some((e) => e.zone === "commander")) return { candidates, note: undefined };
  const total = entries.filter((e) => e.zone !== "maybe").reduce((n, e) => n + e.qty, 0);
  const first = entries.find((e) => e.zone === "main");
  if (first && total === 100 && first.qty === 1 && eligible(first)) {
    first.zone = "commander";
    // A pair listed first: "Partner with" each other, or both with a pairing keyword.
    const mains = entries.filter((e) => e.zone === "main");
    const second = mains[0];
    if (second && second.qty === 1 && pairsWith(cards.get(first.oracle_id), cards.get(second.oracle_id))) {
      second.zone = "commander";
      return { candidates, note: `No commander was marked, so I used the first two cards as a pair: ${first.name} and ${second.name}. Pick a different one if that's wrong.` };
    }
    return { candidates, note: `No commander was marked, so I used the first card, ${first.name}. Pick a different one if that's wrong.` };
  }
  return { candidates, note: "No commander was marked. Pick one from the list." };
}

const PAIRING = /\b(Partner|Friends forever|Doctor's companion)\b/i;
/** Whether two cards can share the command zone (validation still has the final word). */
function pairsWith(a: Card | undefined, b: Card | undefined): boolean {
  if (!a || !b) return false;
  const named = (x: Card, y: Card) => new RegExp(`Partner with ${y.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "i").test(x.oracle_text);
  if (named(a, b) || named(b, a)) return true;
  if (/Choose a Background/i.test(a.oracle_text) && /\bBackground\b/.test(b.type_line)) return true;
  if (/Choose a Background/i.test(b.oracle_text) && /\bBackground\b/.test(a.type_line)) return true;
  const kw = (x: Card) => (x.oracle_text.match(PAIRING)?.[1] ?? "").toLowerCase();
  const ka = kw(a);
  return ka !== "" && ka === kw(b) && !/Partner with/i.test(a.oracle_text) && !/Partner with/i.test(b.oracle_text);
}

function guessDeckName(entries: { zone: Zone; name: string }[]): string | null {
  const cmd = entries.filter((e) => e.zone === "commander").map((e) => e.name.split(",")[0]);
  return cmd.length ? cmd.join(" + ") : null;
}

export async function commitDeckImport(ctx: Ctx, input: { preview_id: string; name?: string; is_built?: boolean }) {
  const row = await ctx.db.prepare(`SELECT * FROM import_previews WHERE id = ?`).bind(input.preview_id).first<{ payload: string; used_at: string | null; deck_id: string | null }>();
  if (!row) throw new UserError("No such import preview.", 404);
  const payload = JSON.parse(row.payload) as ImportPreviewPayload;
  if (row.used_at) {
    // Exact retry: return what the first commit made instead of importing twice.
    const done = await ctx.db.prepare(`SELECT target FROM audit_events WHERE action = 'deck.import' AND detail LIKE ? ORDER BY id DESC LIMIT 1`).bind(`%"preview_id":"${input.preview_id}"%`).first<{ target: string }>();
    if (done) return { already_committed: true, ...(await deckSummary(ctx, done.target.split("@")[0]!)) };
    throw new UserError("This preview was already used.", 409);
  }
  if (!payload.entries.length) throw new UserError("Nothing resolved in this preview, so there is nothing to import.");
  const name = (input.name && input.name.trim()) || payload.deck_name;
  let deckId = payload.deck_id;
  let revision = 1;
  const stmts: D1PreparedStatement[] = [];
  if (deckId) {
    const d = await ctx.db.prepare(`SELECT current_revision FROM decks WHERE id = ?`).bind(deckId).first<{ current_revision: number }>();
    if (!d) throw new UserError("That deck no longer exists.", 404);
    revision = d.current_revision + 1;
    stmts.push(ctx.db.prepare(`INSERT INTO deck_revisions (deck_id, revision, parent_revision, message, source, created_by) VALUES (?, ?, ?, ?, 'import', ?)`).bind(deckId, revision, d.current_revision, `Re-imported list`, ctx.actor));
    stmts.push(ctx.db.prepare(`UPDATE decks SET current_revision = ?, updated_at = datetime('now') WHERE id = ? AND current_revision = ?`).bind(revision, deckId, d.current_revision));
  } else {
    deckId = newId("deck");
    stmts.push(ctx.db.prepare(`INSERT INTO decks (id, name, current_revision, is_built) VALUES (?, ?, 1, ?)`).bind(deckId, name, input.is_built ? 1 : 0));
    stmts.push(ctx.db.prepare(`INSERT INTO deck_revisions (deck_id, revision, parent_revision, message, source, created_by) VALUES (?, 1, NULL, 'Imported', 'import', ?)`).bind(deckId, ctx.actor));
  }
  stmts.push(...entryInserts(ctx.db, deckId, revision, payload.entries));
  stmts.push(ctx.db.prepare(`UPDATE import_previews SET used_at = datetime('now') WHERE id = ? AND used_at IS NULL`).bind(input.preview_id));
  stmts.push(
    ctx.db
      .prepare(`INSERT INTO audit_events (actor, client, action, target, detail) VALUES (?, ?, 'deck.import', ?, ?)`)
      .bind(ctx.actor, ctx.client, `${deckId}@${revision}`, JSON.stringify({ preview_id: input.preview_id, cards: payload.entries.length })),
  );
  await ctx.db.batch(stmts);
  return { committed: true, ...(await deckSummary(ctx, deckId)) };
}

// ---------- Read ----------

export async function listDecks(ctx: Ctx, includeArchived = false) {
  const { results } = await ctx.db
    .prepare(
      `SELECT d.id, d.name, d.current_revision, d.is_built, d.archived, d.updated_at,
        (SELECT group_concat(json_extract(c.card, '$.name'), ' + ') FROM deck_entries e JOIN cards c ON c.oracle_id = e.oracle_id
          WHERE e.deck_id = d.id AND e.revision = d.current_revision AND e.zone = 'commander') AS commanders,
        (SELECT COALESCE(SUM(qty),0) FROM deck_entries e WHERE e.deck_id = d.id AND e.revision = d.current_revision AND e.zone IN ('commander','main')) AS card_count,
        (SELECT COUNT(*) FROM proposals p WHERE p.deck_id = d.id AND p.status = 'pending') AS pending_proposals
       FROM decks d ${includeArchived ? "" : "WHERE d.archived = 0"} ORDER BY d.updated_at DESC`,
    )
    .all();
  return { decks: results ?? [] };
}

async function loadDeckRow(ctx: Ctx, deckId: string) {
  const deck = await ctx.db.prepare(`SELECT * FROM decks WHERE id = ?`).bind(deckId).first<{ id: string; name: string; current_revision: number; intent: string; is_built: number; archived: number; updated_at: string }>();
  if (!deck) throw new UserError("No such deck.", 404);
  return deck;
}

export async function loadEntries(ctx: Ctx, deckId: string, revision: number) {
  const { results } = await ctx.db
    .prepare(
      `SELECT e.oracle_id, e.zone, e.qty, e.set_code, e.collector_number, ${OWNED_QTY_SQL.replace(/cards\.oracle_id/g, "e.oracle_id")} AS owned
       FROM deck_entries e WHERE e.deck_id = ? AND e.revision = ?`,
    )
    .bind(deckId, revision)
    .all<Entry & { set_code: string | null; collector_number: string | null; owned: number }>();
  return results ?? [];
}

export async function deckSummary(ctx: Ctx, deckId: string) {
  const deck = await loadDeckRow(ctx, deckId);
  const entries = await loadEntries(ctx, deckId, deck.current_revision);
  const cards = await cardsByIds(ctx.db, entries.map((e) => e.oracle_id));
  const v = validate(entries, cards);
  return { deck_id: deck.id, name: deck.name, revision: deck.current_revision, legal: v.ok, total_cards: v.total_cards, commanders: v.commanders, errors: v.errors.length };
}

export async function getDeck(ctx: Ctx, deckId: string, opts: { revision?: number; include_analysis?: boolean } = {}) {
  const deck = await loadDeckRow(ctx, deckId);
  const revision = opts.revision ?? deck.current_revision;
  const rev = await ctx.db.prepare(`SELECT * FROM deck_revisions WHERE deck_id = ? AND revision = ?`).bind(deckId, revision).first();
  if (!rev) throw new UserError(`Deck has no revision ${revision}.`, 404);
  const entries = await loadEntries(ctx, deckId, revision);
  const cards = await cardsByIds(ctx.db, entries.map((e) => e.oracle_id));
  const images = await imageIds(ctx.db, entries);
  const list = entries
    .map((e, i) => {
      const c = cards.get(e.oracle_id);
      const inDeck = e.zone !== "maybe";
      return {
        oracle_id: e.oracle_id,
        name: c?.name ?? "(card missing from catalog)",
        zone: e.zone,
        qty: e.qty,
        mana_cost: c?.mana_cost ?? "",
        mv: c?.mv ?? 0,
        type_line: c?.type_line ?? "",
        roles: c?.roles ?? [],
        game_changer: c?.game_changer === true,
        price_usd: c?.prices?.usd ? Number(c.prices.usd) : null,
        owned: e.owned,
        missing: inDeck ? Math.max(0, e.qty - e.owned) : 0,
        set_code: e.set_code,
        collector_number: e.collector_number,
        image_id: images[i],
      };
    })
    .sort((a, b) => ZONES.indexOf(a.zone) - ZONES.indexOf(b.zone) || a.name.localeCompare(b.name));
  const validation = validate(entries, cards);
  const missing = list.filter((e) => e.missing > 0 && !deck.is_built);
  const result: Record<string, unknown> = {
    deck_id: deck.id,
    name: deck.name,
    revision,
    current_revision: deck.current_revision,
    is_built: deck.is_built === 1,
    intent: JSON.parse(deck.intent || "{}"),
    revision_info: rev,
    validation,
    cards: list,
    ownership: deck.is_built
      ? { note: "This deck is marked as built, so its cards count as owned." }
      : {
          missing_cards: missing.map((e) => e.name),
          missing_count: missing.reduce((n, e) => n + e.missing, 0),
          missing_cost_usd: Math.round(missing.reduce((n, e) => n + (e.price_usd ?? 0) * e.missing, 0) * 100) / 100,
        },
  };
  if (opts.include_analysis !== false) {
    result.analysis = analyze(entries, cards);
    const combos = await deckCombos(ctx.db, entries.filter((e) => e.zone !== "maybe").map((e) => e.oracle_id), { identity: validation.color_identity || undefined });
    result.combos = combos;
    result.strategy = assessStrategy(entries, cards, combos);
  }
  return result;
}

export async function listRevisions(ctx: Ctx, deckId: string) {
  await loadDeckRow(ctx, deckId);
  const { results } = await ctx.db.prepare(`SELECT revision, parent_revision, message, source, proposal_id, created_by, created_at FROM deck_revisions WHERE deck_id = ? ORDER BY revision DESC`).bind(deckId).all();
  return { deck_id: deckId, revisions: results ?? [] };
}

export async function diffRevisions(ctx: Ctx, deckId: string, from: number, to: number) {
  const a = await loadEntries(ctx, deckId, from);
  const b = await loadEntries(ctx, deckId, to);
  const key = (e: Entry) => `${e.oracle_id}|${e.zone}`;
  const am = new Map(a.map((e) => [key(e), e]));
  const bm = new Map(b.map((e) => [key(e), e]));
  const cards = await cardsByIds(ctx.db, [...a, ...b].map((e) => e.oracle_id));
  const added: { name: string; zone: Zone; qty: number }[] = [];
  const removed: { name: string; zone: Zone; qty: number }[] = [];
  for (const [k, e] of bm) {
    const d = e.qty - (am.get(k)?.qty ?? 0);
    if (d > 0) added.push({ name: cards.get(e.oracle_id)?.name ?? e.oracle_id, zone: e.zone, qty: d });
  }
  for (const [k, e] of am) {
    const d = e.qty - (bm.get(k)?.qty ?? 0);
    if (d > 0) removed.push({ name: cards.get(e.oracle_id)?.name ?? e.oracle_id, zone: e.zone, qty: d });
  }
  return { deck_id: deckId, from, to, added, removed };
}

export async function exportDeck(ctx: Ctx, deckId: string, revision?: number, withPrintings = true) {
  const deck = await loadDeckRow(ctx, deckId);
  const rev = revision ?? deck.current_revision;
  const entries = await loadEntries(ctx, deckId, rev);
  const cards = await cardsByIds(ctx.db, entries.map((e) => e.oracle_id));
  const text = formatDecklist(
    entries.map((e) => ({ name: cards.get(e.oracle_id)?.name ?? e.oracle_id, qty: e.qty, zone: e.zone, set_code: e.set_code?.toUpperCase(), collector_number: e.collector_number })),
    withPrintings,
  );
  return { deck_id: deckId, name: deck.name, revision: rev, text };
}

export async function updateDeckMeta(ctx: Ctx, deckId: string, patch: { name?: string; is_built?: boolean; archived?: boolean; intent?: Record<string, unknown> }) {
  const deck = await loadDeckRow(ctx, deckId);
  const sets: string[] = [];
  const args: unknown[] = [];
  if (patch.name !== undefined) {
    if (!patch.name.trim()) throw new UserError("Name can't be empty.");
    sets.push("name = ?");
    args.push(patch.name.trim());
  }
  if (patch.is_built !== undefined) {
    sets.push("is_built = ?");
    args.push(patch.is_built ? 1 : 0);
  }
  if (patch.archived !== undefined) {
    sets.push("archived = ?");
    args.push(patch.archived ? 1 : 0);
  }
  if (patch.intent !== undefined) {
    const intent = { ...JSON.parse(deck.intent || "{}"), ...patch.intent };
    if (JSON.stringify(intent).length > 20_000) throw new UserError("Deck intent is too long.");
    sets.push("intent = ?");
    args.push(JSON.stringify(intent));
  }
  if (!sets.length) throw new UserError("Nothing to change.");
  await ctx.db.prepare(`UPDATE decks SET ${sets.join(", ")}, updated_at = datetime('now') WHERE id = ?`).bind(...args, deckId).run();
  await audit(ctx, "deck.update", deckId, patch);
  return deckSummary(ctx, deckId);
}

// ---------- Proposals ----------

export interface ProposalItemInput {
  action: "add" | "cut";
  card: string; // name or oracle id
  qty?: number;
  zone?: Zone;
  reason?: string;
}

function applyItems(entries: Entry[], items: { action: "add" | "cut"; oracle_id: string; qty: number; zone: Zone }[]): { entries: Entry[]; problems: string[] } {
  const m = new Map(entries.map((e) => [`${e.oracle_id}|${e.zone}`, { ...e }]));
  const problems: string[] = [];
  for (const it of items) {
    const k = `${it.oracle_id}|${it.zone}`;
    const cur = m.get(k);
    if (it.action === "add") {
      if (cur) cur.qty += it.qty;
      else m.set(k, { oracle_id: it.oracle_id, zone: it.zone, qty: it.qty });
    } else {
      if (!cur || cur.qty < it.qty) problems.push(`Can't cut ${it.qty} of ${it.oracle_id} from ${it.zone}: the deck has ${cur?.qty ?? 0}.`);
      else if (cur.qty === it.qty) m.delete(k);
      else cur.qty -= it.qty;
    }
  }
  return { entries: [...m.values()], problems };
}

export function keyMetrics(entries: Entry[], cards: Map<string, Card>) {
  const a = analyze(entries, cards);
  return {
    lands: a.draw_odds.lands,
    cheap_ramp: a.draw_odds.cheap_ramp,
    avg_mv_nonland: a.stats.avg_mv_nonland,
    p_opening_2_to_4_lands: a.draw_odds.p_opening_2_to_4_lands,
    commander_on_curve: a.draw_odds.commander_on_curve.map((c) => ({ commander: c.commander, p: c.p_castable_on_curve_estimate })),
    roles: a.role_coverage.counts,
    total_price_usd: a.stats.total_price_usd,
  };
}

export async function createProposal(ctx: Ctx, input: { deck_id: string; base_revision?: number; title?: string; rationale?: string; items: ProposalItemInput[] }) {
  const deck = await loadDeckRow(ctx, input.deck_id);
  const base = input.base_revision ?? deck.current_revision;
  if (base !== deck.current_revision) throw new UserError(`Revision ${base} is not current (current is ${deck.current_revision}). Re-read the deck and propose against the current revision.`, 409);
  if (!Array.isArray(input.items) || !input.items.length) throw new UserError("A proposal needs at least one add or cut.");
  if (input.items.length > 60) throw new UserError("Keep a proposal to 60 changes or fewer.");

  // Resolve card references (oracle id or name).
  const refs = input.items.map((i) => String(i.card ?? "").trim());
  const asIds = await cardsByIds(ctx.db, refs);
  const byName = await resolveNames(ctx.db, refs.filter((r) => !asIds.has(r)));
  const items = input.items.map((i, n) => {
    const ref = refs[n]!;
    const oracle_id = asIds.has(ref) ? ref : byName.get(nameKey(ref));
    if (!oracle_id) throw new UserError(`Couldn't find a card called "${ref}".`);
    if (i.action !== "add" && i.action !== "cut") throw new UserError(`Item ${n + 1}: action must be "add" or "cut".`);
    const qty = Math.max(1, Math.trunc(Number(i.qty ?? 1)));
    const zone: Zone = i.zone && ZONES.includes(i.zone) ? i.zone : "main";
    return { action: i.action, oracle_id, qty, zone, reason: i.reason ? String(i.reason).slice(0, 500) : null };
  });

  const before = await loadEntries(ctx, input.deck_id, base);
  const { entries: after, problems } = applyItems(before, items);
  if (problems.length) {
    const names = await cardsByIds(ctx.db, items.map((i) => i.oracle_id));
    throw new UserError(problems.map((p) => p.replace(/[0-9a-f-]{36}/, (id) => names.get(id)?.name ?? id)).join(" "));
  }
  const cards = await cardsByIds(ctx.db, [...before, ...after].map((e) => e.oracle_id));
  const validation = validate(after, cards);
  const id = newId("prop");
  const stmts = [
    ctx.db
      .prepare(`INSERT INTO proposals (id, deck_id, base_revision, title, rationale, validation, created_by, created_via) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(id, input.deck_id, base, input.title?.slice(0, 200) ?? null, input.rationale?.slice(0, 4000) ?? null, JSON.stringify(validation), ctx.actor, ctx.client),
    ...items.map((i) => ctx.db.prepare(`INSERT INTO proposal_items (proposal_id, action, oracle_id, zone, qty, reason) VALUES (?, ?, ?, ?, ?, ?)`).bind(id, i.action, i.oracle_id, i.zone, i.qty, i.reason)),
    ctx.db.prepare(`INSERT INTO audit_events (actor, client, action, target, detail) VALUES (?, ?, 'proposal.create', ?, ?)`).bind(ctx.actor, ctx.client, id, JSON.stringify({ deck_id: input.deck_id, base, items: items.length })),
  ];
  await ctx.db.batch(stmts);
  return {
    ...(await getProposal(ctx, id)),
    metrics_before: keyMetrics(before, cards),
    metrics_after: keyMetrics(after, cards),
  };
}

export async function getProposal(ctx: Ctx, id: string) {
  const p = await ctx.db.prepare(`SELECT * FROM proposals WHERE id = ?`).bind(id).first<Record<string, unknown> & { validation: string; deck_id: string; base_revision: number; status: string; title: string | null; applied_revision: number | null }>();
  if (!p) throw new UserError("No such proposal.", 404);
  const { results } = await ctx.db.prepare(`SELECT * FROM proposal_items WHERE proposal_id = ?`).bind(id).all<{ action: string; oracle_id: string; zone: Zone; qty: number; reason: string | null }>();
  const cards = await cardsByIds(ctx.db, (results ?? []).map((r) => r.oracle_id));
  const deck = await ctx.db.prepare(`SELECT name, current_revision FROM decks WHERE id = ?`).bind(p.deck_id).first<{ name: string; current_revision: number }>();
  return {
    ...p,
    deck_name: deck?.name,
    stale: p.status === "pending" && deck?.current_revision !== p.base_revision,
    validation: JSON.parse(p.validation || "{}"),
    items: (results ?? []).map((r) => ({ ...r, name: cards.get(r.oracle_id)?.name ?? r.oracle_id })),
  };
}

export async function listProposals(ctx: Ctx, deckId?: string, status?: string) {
  const where: string[] = [];
  const args: unknown[] = [];
  if (deckId) {
    where.push("p.deck_id = ?");
    args.push(deckId);
  }
  if (status) {
    where.push("p.status = ?");
    args.push(status);
  }
  const { results } = await ctx.db
    .prepare(
      `SELECT p.id, p.deck_id, d.name AS deck_name, p.base_revision, d.current_revision, p.title, p.status, p.created_via, p.created_at,
        (SELECT COUNT(*) FROM proposal_items i WHERE i.proposal_id = p.id) AS items
       FROM proposals p JOIN decks d ON d.id = p.deck_id ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY p.created_at DESC LIMIT 100`,
    )
    .bind(...args)
    .all();
  return { proposals: results ?? [] };
}

/**
 * Apply a pending proposal as a new revision. Fails if the deck moved on since the
 * proposal was made. Retrying an already-applied proposal returns the same revision.
 */
export async function applyProposal(ctx: Ctx, id: string, expectedRevision?: number) {
  const p = await getProposal(ctx, id);
  if (p.status === "applied") return { already_applied: true, proposal_id: id, deck_id: p.deck_id, revision: p.applied_revision };
  if (p.status !== "pending") throw new UserError(`This proposal is ${p.status}.`, 409);
  const deck = await loadDeckRow(ctx, p.deck_id);
  if (deck.current_revision !== p.base_revision) throw new UserError(`The deck changed since this proposal (it was made for revision ${p.base_revision}, the deck is now at ${deck.current_revision}). Make a fresh proposal.`, 409);
  if (expectedRevision !== undefined && expectedRevision !== deck.current_revision) throw new UserError(`Expected revision ${expectedRevision}, but the deck is at ${deck.current_revision}.`, 409);
  const before = await loadEntries(ctx, p.deck_id, p.base_revision);
  const { entries: after, problems } = applyItems(before, p.items as { action: "add" | "cut"; oracle_id: string; qty: number; zone: Zone }[]);
  if (problems.length) throw new UserError(problems.join(" "), 409);
  const printings = new Map(before.map((e) => [`${e.oracle_id}|${e.zone}`, e]));
  const next = deck.current_revision + 1;
  await ctx.db.batch([
    // The revision primary key makes a concurrent apply fail as a whole instead of forking.
    ctx.db.prepare(`INSERT INTO deck_revisions (deck_id, revision, parent_revision, message, source, proposal_id, created_by) VALUES (?, ?, ?, ?, 'proposal', ?, ?)`).bind(p.deck_id, next, deck.current_revision, p.title ?? "Applied proposal", id, ctx.actor),
    ...entryInserts(ctx.db, p.deck_id, next, after.map((e) => ({ ...e, set_code: printings.get(`${e.oracle_id}|${e.zone}`)?.set_code ?? null, collector_number: printings.get(`${e.oracle_id}|${e.zone}`)?.collector_number ?? null }))),
    ctx.db.prepare(`UPDATE decks SET current_revision = ?, updated_at = datetime('now') WHERE id = ? AND current_revision = ?`).bind(next, p.deck_id, deck.current_revision),
    ctx.db.prepare(`UPDATE proposals SET status = 'applied', decided_at = datetime('now'), decided_by = ?, applied_revision = ? WHERE id = ? AND status = 'pending'`).bind(ctx.actor, next, id),
    ctx.db.prepare(`INSERT INTO audit_events (actor, client, action, target, detail) VALUES (?, ?, 'proposal.apply', ?, ?)`).bind(ctx.actor, ctx.client, id, JSON.stringify({ deck_id: p.deck_id, revision: next })),
  ]);
  return { applied: true, proposal_id: id, deck_id: p.deck_id, previous_revision: deck.current_revision, revision: next, rollback: `Revision ${deck.current_revision} is kept; re-import or propose the reverse to roll back.` };
}

export async function rejectProposal(ctx: Ctx, id: string) {
  const p = await getProposal(ctx, id);
  if (p.status !== "pending") throw new UserError(`This proposal is already ${p.status}.`, 409);
  await ctx.db.batch([
    ctx.db.prepare(`UPDATE proposals SET status = 'rejected', decided_at = datetime('now'), decided_by = ? WHERE id = ?`).bind(ctx.actor, id),
    ctx.db.prepare(`INSERT INTO audit_events (actor, client, action, target) VALUES (?, ?, 'proposal.reject', ?)`).bind(ctx.actor, ctx.client, id),
  ]);
  return { rejected: true, proposal_id: id };
}
