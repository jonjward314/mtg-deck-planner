// Comprehensive Rules lookup for people and for the MCP assistant. Search is SQLite FTS5
// (BM25 ranking, Porter stemming) over every rule, subrule and glossary entry, so answers
// quote the actual rule text with its number instead of anything from memory.
import { UserError } from "./util.js";
import { ruleRefs } from "./rulesparse.js";

interface RuleOut {
  id: string;
  kind: string;
  section: string;
  title: string;
  text: string;
}

const STOP = new Set(
  "a an and are as at be but by can do does for from get got has have how i if in into is it its me my of on or so than that the their them then there these they this to too up was what when where which who why will with would you your about after before during while any all each".split(" "),
);
const RULE_ID = /^(\d{3}(?:\.\d+[a-z]?)?|\d)$/i;
const RULE_IN_TEXT = /\b(\d{3}\.\d+[a-z]?)\b/i;

async function rulesMeta(db: D1Database): Promise<{ effective: string | null; count: number }> {
  const { results } = await db.prepare(`SELECT key, value FROM catalog_meta WHERE key IN ('rules_effective','rules_count')`).all<{ key: string; value: string }>();
  const m = new Map((results ?? []).map((r) => [r.key, r.value]));
  return { effective: m.get("rules_effective") || null, count: Number(m.get("rules_count") ?? 0) };
}

function ensureLoaded(count: number) {
  if (!count) throw new UserError("The Comprehensive Rules aren't loaded yet. The weekly catalog refresh loads them; run it from GitHub Actions.", 404);
}

const trim = (t: string, max: number) => (t.length > max ? t.slice(0, max).replace(/\s+\S*$/, "") + " …" : t);

/** Words from a question, as quoted FTS5 terms (quotes keep FTS syntax out of user input). */
function terms(query: string): string[] {
  const words = query.toLowerCase().match(/[a-z0-9]+(?:'[a-z]+)?/g) ?? [];
  return [...new Set(words.filter((w) => w.length > 1 && !STOP.has(w)))].slice(0, 12).map((w) => `"${w.replace(/"/g, "")}"`);
}

export async function searchRules(db: D1Database, query: string, limit = 8) {
  const meta = await rulesMeta(db);
  ensureLoaded(meta.count);
  const q = query.trim();
  if (!q) throw new UserError("Give a question, keyword or rule number.");
  limit = Math.min(Math.max(limit, 1), 25);
  if (RULE_ID.test(q) || (RULE_IN_TEXT.test(q) && q.length < 20)) {
    return { mode: "rule_number", ...(await getRule(db, q.match(RULE_IN_TEXT)?.[1] ?? q)) };
  }
  const t = terms(q);
  if (!t.length) throw new UserError("That query has no searchable words. Try a keyword such as 'partner' or 'commander damage'.");

  const out: (RuleOut & { score: number })[] = [];
  const seen = new Set<string>();
  // Glossary hit for the whole phrase ("Commander tax", "Partner") goes first.
  const gl = await db.prepare(`SELECT id, kind, section, title, text FROM rules WHERE kind = 'glossary' AND lower(title) = lower(?)`).bind(q.replace(/[?.!]+$/, "")).first<RuleOut>();
  if (gl) {
    out.push({ ...gl, score: 0 });
    seen.add(gl.id);
  }
  // All words first (precise), then any word (recall), both ranked by BM25 with titles weighted up.
  for (const match of [t.join(" AND "), t.join(" OR ")]) {
    if (out.length >= limit) break;
    const { results } = await db
      .prepare(
        `SELECT r.id, r.kind, r.section, r.title, r.text, bm25(rules_fts, 0.0, 4.0, 1.0) AS score
         FROM rules_fts JOIN rules r ON r.id = rules_fts.id
         WHERE rules_fts MATCH ? ORDER BY score LIMIT ?`,
      )
      .bind(match, limit * 2)
      .all<RuleOut & { score: number }>();
    for (const r of results ?? []) {
      if (out.length >= limit) break;
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      out.push(r);
    }
    if (t.length === 1) break;
  }
  return {
    effective: meta.effective,
    mode: "search",
    query: q,
    results: out.map((r) => ({ id: r.id.startsWith("glossary:") ? r.title : r.id, kind: r.kind, section: r.section, title: r.title, text: trim(r.text, 900) })),
    note: "Quote rule numbers when answering. Call rule_get for a rule's full text and subrules.",
    source: "Magic: The Gathering Comprehensive Rules, Wizards of the Coast (magic.wizards.com/en/rules).",
  };
}

/** One rule with its subrules, a section with its rules, or a glossary term. */
export async function getRule(db: D1Database, idOrTerm: string) {
  const key = idOrTerm.trim().replace(/\.$/, "");
  if (!key) throw new UserError("Give a rule number (702.124) or a glossary term (Partner).");
  const meta = await rulesMeta(db);
  ensureLoaded(meta.count);
  let row = await db.prepare(`SELECT id, kind, section, title, text FROM rules WHERE id = ?`).bind(key.toLowerCase()).first<RuleOut>();
  row ??= await db.prepare(`SELECT id, kind, section, title, text FROM rules WHERE kind = 'glossary' AND lower(title) = lower(?)`).bind(key).first<RuleOut>();
  if (!row) {
    const { results } = await db
      .prepare(`SELECT title FROM rules WHERE kind = 'glossary' AND lower(title) LIKE lower(?) ORDER BY length(title) LIMIT 5`)
      .bind(`%${key.replace(/[%_]/g, "")}%`)
      .all<{ title: string }>();
    throw new UserError(`No rule or glossary term "${key}".${results?.length ? ` Close: ${results.map((r) => r.title).join(", ")}.` : " Try rules_search."}`, 404);
  }
  const childLimit = row.kind === "chapter" ? 60 : 400;
  const { results: kids } = await db
    .prepare(`SELECT id, kind, title, text FROM rules WHERE parent = ? ORDER BY sort LIMIT ?`)
    .bind(row.id, childLimit)
    .all<{ id: string; kind: string; title: string; text: string }>();
  const children = (kids ?? []).map((k) => ({ id: k.id, text: row!.kind === "section" || row!.kind === "chapter" ? trim(k.text, 240) : k.text }));
  const refs = ruleRefs([row.text, ...children.map((c) => c.text)].join("\n")).filter((r) => r !== row!.id && !r.startsWith(row!.id + ".") && !children.some((c) => c.id === r)).slice(0, 15);
  return {
    effective: meta.effective,
    rule: { id: row.kind === "glossary" ? row.title : row.id, kind: row.kind, section: row.section, title: row.title, text: row.text },
    children,
    see_also: refs,
    source: "Magic: The Gathering Comprehensive Rules, Wizards of the Coast (magic.wizards.com/en/rules).",
  };
}

export async function rulingsFor(db: D1Database, oracleId: string) {
  const { results } = await db
    .prepare(`SELECT published_at, source, comment FROM rulings WHERE oracle_id = ? ORDER BY published_at, rowid LIMIT 60`)
    .bind(oracleId)
    .all<{ published_at: string | null; source: string | null; comment: string }>();
  return (results ?? []).map((r) => ({ date: r.published_at, source: r.source, text: r.comment }));
}

export async function catalogMeta(db: D1Database): Promise<Record<string, string>> {
  const { results } = await db.prepare(`SELECT key, value FROM catalog_meta`).all<{ key: string; value: string }>();
  return Object.fromEntries((results ?? []).map((r) => [r.key, r.value]));
}
