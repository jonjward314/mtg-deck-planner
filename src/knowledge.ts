// Deck knowledge: notes (observations, decisions, rejected ideas) and saved analyses.
// History is append-only; correcting a note adds a new one and keeps the old.
import { cardsByIds, resolveNames } from "./catalog.js";
import { validate } from "./analysis.js";
import { keyMetrics, loadEntries, type Ctx } from "./decks.js";
import { nameKey, newId, UserError } from "./util.js";

export const NOTE_KINDS = ["observation", "decision", "rejected", "question"] as const;
const MAX_TITLE = 200;
const MAX_BODY = 8000;
const MAX_FINDINGS = 40_000;
const DIGEST_LIMIT = 50;

interface NoteRow {
  id: string;
  deck_id: string;
  revision: number;
  kind: string;
  title: string;
  body: string;
  cards: string;
  tags: string;
  status: string;
  supersedes: string | null;
  change_reason: string | null;
  created_by: string | null;
  created_via: string | null;
  created_at: string;
}

async function deckRevision(ctx: Ctx, deckId: string, revision?: number) {
  const deck = await ctx.db.prepare(`SELECT current_revision FROM decks WHERE id = ?`).bind(deckId).first<{ current_revision: number }>();
  if (!deck) throw new UserError("No such deck.", 404);
  const rev = revision ?? deck.current_revision;
  const found = await ctx.db.prepare(`SELECT revision FROM deck_revisions WHERE deck_id = ? AND revision = ?`).bind(deckId, rev).first();
  if (!found) throw new UserError(`Deck has no revision ${rev}.`, 404);
  return { revision: rev, current: deck.current_revision };
}

/** Card names or oracle ids -> oracle ids. Unknown cards are refused, so notes stay findable. */
async function cardIds(ctx: Ctx, refs: string[]): Promise<string[]> {
  const wanted = refs.map((r) => r.trim()).filter(Boolean);
  if (wanted.length > 60) throw new UserError("Link a note to 60 cards or fewer.");
  if (!wanted.length) return [];
  const asIds = await cardsByIds(ctx.db, wanted);
  const byName = await resolveNames(ctx.db, wanted.filter((r) => !asIds.has(r)));
  const ids = wanted.map((ref) => {
    const id = asIds.has(ref) ? ref : byName.get(nameKey(ref));
    if (!id) throw new UserError(`Couldn't find a card called "${ref}".`);
    return id;
  });
  return [...new Set(ids)];
}

const cleanTags = (tags: string[]) => [...new Set(tags.map((t) => t.trim().toLowerCase()).filter(Boolean))].slice(0, 20);

function text(value: string | undefined, max: number, label: string): string {
  const v = (value ?? "").trim();
  if (v.length > max) throw new UserError(`${label} is too long (limit ${max} characters).`);
  return v;
}

function noteKind(kind: string | undefined): string {
  if (!kind || !(NOTE_KINDS as readonly string[]).includes(kind)) throw new UserError(`kind must be one of: ${NOTE_KINDS.join(", ")}.`);
  return kind;
}

/** Rows as returned to callers, with card ids turned into names. */
async function present(ctx: Ctx, rows: NoteRow[]) {
  const parsed = rows.map((r) => ({ ...r, cards: JSON.parse(r.cards) as string[], tags: JSON.parse(r.tags) as string[] }));
  const cards = await cardsByIds(ctx.db, parsed.flatMap((r) => r.cards));
  return parsed.map((r) => ({ ...r, cards: r.cards.map((id) => cards.get(id)?.name ?? id) }));
}

const auditStmt = (ctx: Ctx, action: string, target: string, detail: unknown) =>
  ctx.db.prepare(`INSERT INTO audit_events (actor, client, action, target, detail) VALUES (?, ?, ?, ?, ?)`).bind(ctx.actor, ctx.client, action, target, JSON.stringify(detail));

const noteInsert = (ctx: Ctx, r: Omit<NoteRow, "status" | "created_by" | "created_via" | "created_at">) =>
  ctx.db
    .prepare(`INSERT INTO deck_notes (id, deck_id, revision, kind, title, body, cards, tags, supersedes, change_reason, created_by, created_via) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(r.id, r.deck_id, r.revision, r.kind, r.title, r.body, r.cards, r.tags, r.supersedes, r.change_reason, ctx.actor, ctx.client);

async function loadNote(ctx: Ctx, id: string) {
  const row = await ctx.db.prepare(`SELECT * FROM deck_notes WHERE id = ?`).bind(id).first<NoteRow>();
  if (!row) throw new UserError("No such note.", 404);
  return row;
}

export async function addNote(ctx: Ctx, input: { deck_id: string; kind?: string; title?: string; body?: string; cards?: string[]; tags?: string[]; revision?: number }) {
  const { revision } = await deckRevision(ctx, input.deck_id, input.revision);
  const kind = noteKind(input.kind);
  const title = text(input.title, MAX_TITLE, "Title");
  if (!title) throw new UserError('Missing "title".');
  const id = newId("note");
  await ctx.db.batch([
    noteInsert(ctx, { id, deck_id: input.deck_id, revision, kind, title, body: text(input.body, MAX_BODY, "Body"), cards: JSON.stringify(await cardIds(ctx, input.cards ?? [])), tags: JSON.stringify(cleanTags(input.tags ?? [])), supersedes: null, change_reason: null }),
    auditStmt(ctx, "note.add", id, { deck_id: input.deck_id, revision, kind }),
  ]);
  return { note: (await present(ctx, [await loadNote(ctx, id)]))[0] };
}

/**
 * Correct a note (a new note supersedes it; unspecified fields carry over) or retract it.
 * Either way the old text stays readable.
 */
export async function updateNote(ctx: Ctx, input: { note_id: string; reason?: string; retract?: boolean; kind?: string; title?: string; body?: string; cards?: string[]; tags?: string[] }) {
  const old = await loadNote(ctx, input.note_id);
  if (old.status !== "active") throw new UserError(`This note is already ${old.status}. Update the newest version instead.`, 409);
  const reason = text(input.reason, 1000, "Reason");
  if (!reason) throw new UserError('Say why in "reason".');
  const changes = [input.kind, input.title, input.body, input.cards, input.tags].some((v) => v !== undefined);
  if (input.retract) {
    if (changes) throw new UserError("Either retract the note or correct it, not both.");
    await ctx.db.batch([
      ctx.db.prepare(`UPDATE deck_notes SET status = 'retracted', change_reason = ? WHERE id = ? AND status = 'active'`).bind(reason, old.id),
      auditStmt(ctx, "note.retract", old.id, { deck_id: old.deck_id }),
    ]);
    return { retracted: true, note: (await present(ctx, [await loadNote(ctx, old.id)]))[0] };
  }
  if (!changes) throw new UserError("Nothing to change. Pass new text, kind, cards or tags, or retract: true.");
  const { current } = await deckRevision(ctx, old.deck_id);
  const title = input.title === undefined ? old.title : text(input.title, MAX_TITLE, "Title");
  if (!title) throw new UserError("A note needs a title.");
  const id = newId("note");
  await ctx.db.batch([
    noteInsert(ctx, {
      id,
      deck_id: old.deck_id,
      revision: current,
      kind: input.kind === undefined ? old.kind : noteKind(input.kind),
      title,
      body: input.body === undefined ? old.body : text(input.body, MAX_BODY, "Body"),
      cards: input.cards === undefined ? old.cards : JSON.stringify(await cardIds(ctx, input.cards)),
      tags: input.tags === undefined ? old.tags : JSON.stringify(cleanTags(input.tags)),
      supersedes: old.id,
      change_reason: reason,
    }),
    ctx.db.prepare(`UPDATE deck_notes SET status = 'superseded' WHERE id = ? AND status = 'active'`).bind(old.id),
    auditStmt(ctx, "note.supersede", id, { deck_id: old.deck_id, supersedes: old.id }),
  ]);
  return { superseded: old.id, note: (await present(ctx, [await loadNote(ctx, id)]))[0] };
}

export async function searchNotes(ctx: Ctx, input: { deck_id?: string; query?: string; card?: string; kind?: string; tag?: string; include_inactive?: boolean; limit?: number; offset?: number }) {
  const where: string[] = [];
  const args: unknown[] = [];
  if (input.deck_id) {
    where.push("deck_id = ?");
    args.push(input.deck_id);
  }
  if (!input.include_inactive) where.push("status = 'active'");
  if (input.kind) {
    where.push("kind = ?");
    args.push(noteKind(input.kind));
  }
  if (input.tag) {
    where.push("EXISTS (SELECT 1 FROM json_each(deck_notes.tags) WHERE value = ?)");
    args.push(input.tag.trim().toLowerCase());
  }
  if (input.card) {
    where.push("EXISTS (SELECT 1 FROM json_each(deck_notes.cards) WHERE value = ?)");
    args.push((await cardIds(ctx, [input.card]))[0]);
  }
  // Every word must appear in the title or body.
  for (const word of (input.query ?? "").split(/\s+/).filter(Boolean).slice(0, 12)) {
    where.push("(title LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\')");
    const like = `%${word.replace(/[\\%_]/g, "\\$&")}%`;
    args.push(like, like);
  }
  const limit = Math.min(Math.max(input.limit ?? 25, 1), 100);
  const offset = Math.max(input.offset ?? 0, 0);
  const clause = where.length ? "WHERE " + where.join(" AND ") : "";
  const total = await ctx.db.prepare(`SELECT COUNT(*) AS n FROM deck_notes ${clause}`).bind(...args).first<{ n: number }>();
  const { results } = await ctx.db.prepare(`SELECT * FROM deck_notes ${clause} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`).bind(...args, limit, offset).all<NoteRow>();
  return { total: total?.n ?? 0, notes: await present(ctx, results ?? []) };
}

export async function saveAnalysis(ctx: Ctx, input: { deck_id: string; revision?: number; kind?: string; title?: string; summary?: string; findings?: Record<string, unknown> }) {
  const { revision } = await deckRevision(ctx, input.deck_id, input.revision);
  const title = text(input.title, MAX_TITLE, "Title");
  if (!title) throw new UserError('Missing "title".');
  const summary = text(input.summary, MAX_BODY, "Summary");
  const findings = JSON.stringify(input.findings ?? {});
  if (findings.length > MAX_FINDINGS) throw new UserError(`Findings are too large (limit ${MAX_FINDINGS} characters).`);
  if (!summary && findings === "{}") throw new UserError("Pass a summary or findings to save.");
  const kind = text(input.kind, 40, "Kind").toLowerCase() || "general";
  const entries = await loadEntries(ctx, input.deck_id, revision);
  const cards = await cardsByIds(ctx.db, entries.map((e) => e.oracle_id));
  const v = validate(entries, cards);
  const metrics = { legal: v.ok, total_cards: v.total_cards, ...keyMetrics(entries, cards) };
  const id = newId("ana");
  await ctx.db.batch([
    ctx.db
      .prepare(`INSERT INTO deck_analyses (id, deck_id, revision, kind, title, summary, findings, metrics, created_by, created_via) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(id, input.deck_id, revision, kind, title, summary, findings, JSON.stringify(metrics), ctx.actor, ctx.client),
    auditStmt(ctx, "analysis.save", id, { deck_id: input.deck_id, revision, kind }),
  ]);
  return { saved: true, analysis_id: id, deck_id: input.deck_id, revision, kind, metrics };
}

export async function analysisHistory(ctx: Ctx, input: { deck_id: string; kind?: string; limit?: number }) {
  const { current } = await deckRevision(ctx, input.deck_id);
  const kind = input.kind?.trim().toLowerCase();
  const limit = Math.min(Math.max(input.limit ?? 20, 1), 50);
  const { results } = await ctx.db
    .prepare(`SELECT * FROM deck_analyses WHERE deck_id = ? ${kind ? "AND kind = ?" : ""} ORDER BY revision DESC, created_at DESC, rowid DESC LIMIT ?`)
    .bind(input.deck_id, ...(kind ? [kind] : []), limit)
    .all<Record<string, unknown> & { revision: number; findings: string; metrics: string }>();
  return {
    deck_id: input.deck_id,
    current_revision: current,
    analyses: (results ?? []).map((r) => ({ ...r, outdated: r.revision !== current, findings: JSON.parse(r.findings), metrics: JSON.parse(r.metrics) })),
  };
}

/** Short index shown with a deck, so a new session sees prior decisions without asking. */
export async function deckKnowledge(ctx: Ctx, deckId: string) {
  const { total, notes } = await searchNotes(ctx, { deck_id: deckId, limit: DIGEST_LIMIT });
  const a = await ctx.db.prepare(`SELECT COUNT(*) AS n FROM deck_analyses WHERE deck_id = ?`).bind(deckId).first<{ n: number }>();
  return {
    active_notes: total,
    notes: notes.map((n) => ({ id: n.id, kind: n.kind, title: n.title, cards: n.cards, revision: n.revision })),
    saved_analyses: a?.n ?? 0,
  };
}
