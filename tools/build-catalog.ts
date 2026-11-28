// Build the card catalog as SQL files for D1, from Scryfall bulk data and (optionally)
// Commander Spellbook combos. Runs on a machine that can reach Scryfall (the owner's PC);
// nothing private is involved, only public card data.
//
//   npm run cards:build -- [--oracle FILE|auto] [--default FILE|auto] [--spellbook FILE] [--out build/catalog] [--upsert]
//
// --upsert (used by the weekly refresh) updates rows in place instead of emptying the
// tables first, so the live site keeps working while the load runs.
//
// FILE can be .json, .jsonl or either one .gz-compressed. "auto" downloads the current
// Scryfall bulk file. Then load it with: npm run cards:load:remote
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, rmSync, type WriteStream } from "node:fs";
import { createGunzip } from "node:zlib";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { join } from "node:path";
import { extractPrinting, mapScryfallCard, projectedColumns, colorIdentitySorted } from "../vendor/mtg-edh-mcp/src/index/map.js";
import type { ScryfallCardRaw } from "../vendor/mtg-edh-mcp/src/ingest/scryfallTypes.js";
import { nameKey } from "../src/util.js";

const UA = "mtg-deck-planner/0.1 (private catalog builder)";
const SKIP_LAYOUTS = new Set(["token", "double_faced_token", "art_series", "emblem"]);
const MAX_STMT = 90_000; // D1 caps one SQL statement at 100 KB.
const MAX_FILE = 40_000_000;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const q = (v: unknown): string => {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "NULL";
  if (typeof v === "boolean") return v ? "1" : "0";
  return `'${String(v).replace(/\u0000/g, "").replace(/'/g, "''")}'`;
};

/** Writes multi-row INSERTs, splitting statements under D1's size cap and files under MAX_FILE. */
class SqlWriter {
  private file: WriteStream | null = null;
  private fileBytes = 0;
  private fileNo = 0;
  private rows: string[] = [];
  private rowBytes = 0;
  constructor(private dir: string, private prefix: string, private head: string, private preamble = "") {}
  private open() {
    this.file?.end();
    this.fileNo++;
    this.file = createWriteStream(join(this.dir, `${this.prefix}_${String(this.fileNo).padStart(3, "0")}.sql`));
    this.fileBytes = 0;
    if (this.fileNo === 1 && this.preamble) {
      this.file.write(this.preamble);
      this.fileBytes += this.preamble.length;
    }
  }
  private flush() {
    if (!this.rows.length) return;
    const stmt = `${this.head} VALUES\n${this.rows.join(",\n")};\n`;
    if (!this.file || this.fileBytes + stmt.length > MAX_FILE) this.open();
    this.file!.write(stmt);
    this.fileBytes += stmt.length;
    this.rows = [];
    this.rowBytes = 0;
  }
  add(values: unknown[]) {
    const row = `(${values.map(q).join(",")})`;
    if (row.length + this.head.length > MAX_STMT) throw new Error(`Row too large for D1 (${row.length} bytes): ${row.slice(0, 120)}`);
    if (this.rowBytes + row.length + this.head.length > MAX_STMT) this.flush();
    this.rows.push(row);
    this.rowBytes += row.length + 2;
  }
  async close() {
    this.flush();
    if (this.file) await new Promise<void>((r) => this.file!.end(r));
  }
}

async function bulkUrl(type: string): Promise<{ url: string; updated_at: string }> {
  const res = await fetch("https://api.scryfall.com/bulk-data", { headers: { "user-agent": UA, accept: "application/json" } });
  if (!res.ok) throw new Error(`Scryfall bulk-data: ${res.status}`);
  const body = (await res.json()) as { data?: Record<string, unknown>[] };
  const item = (body.data ?? []).find((d) => d.type === type);
  if (!item) throw new Error(`No ${type} bulk file listed. Types: ${(body.data ?? []).map((d) => d.type).join(", ")}`);
  // download_uri is the documented field; fall back to any https URL to a .json/.jsonl(.gz) file.
  const url =
    typeof item.download_uri === "string"
      ? item.download_uri
      : Object.values(item).find((v): v is string => typeof v === "string" && /^https:\/\/\S+\.jsonl?(\.gz)?(\?|$)/.test(v));
  if (!url) throw new Error(`Scryfall's ${type} entry has no download URL. Fields: ${JSON.stringify(item).slice(0, 800)}`);
  return { url, updated_at: String(item.updated_at ?? new Date().toISOString()) };
}

async function openLines(src: string): Promise<AsyncIterable<string>> {
  let stream: NodeJS.ReadableStream;
  if (/^https:\/\//.test(src)) {
    const res = await fetch(src, { headers: { "user-agent": UA } });
    if (!res.ok || !res.body) throw new Error(`Download failed ${res.status}: ${src}`);
    stream = Readable.fromWeb(res.body as never);
  } else {
    if (!existsSync(src)) throw new Error(`No such file: ${src}`);
    stream = createReadStream(src);
  }
  if (src.endsWith(".gz")) stream = stream.pipe(createGunzip());
  return createInterface({ input: stream, crlfDelay: Infinity });
}

/**
 * Yields objects from a JSON array file written one object per line (Scryfall's bulk
 * format), or from JSONL. Fails loudly on anything else rather than guessing.
 */
async function* objects<T>(src: string): AsyncGenerator<T> {
  let n = 0;
  for await (const raw of await openLines(src)) {
    let line = raw.trim();
    if (!line || line === "[" || line === "]") continue;
    if (line.startsWith("[")) line = line.slice(1);
    if (line.endsWith("}]")) line = line.slice(0, -1);
    if (line.endsWith(",")) line = line.slice(0, -1);
    if (!line) continue;
    try {
      yield JSON.parse(line) as T;
    } catch {
      throw new Error(`${src}: line ${n + 1} is not a complete JSON object. Expected Scryfall bulk JSON (one card per line) or JSONL.`);
    }
    n++;
  }
}

// ---- Commander Spellbook: accept the raw API/bulk variant shape or the compact JSONL from the old project.
interface ComboOut {
  id: string;
  identity: string;
  uses: { name: string; oracle_id: string | null; quantity: number; zones: string[] }[];
  requires: { template: string; quantity: number; zones: string[] }[];
  produces: string[];
  prerequisites: string | null;
  steps: string | null;
  mana: string | null;
  bracket: string | null;
  popularity: number | null;
}
function normalizeVariant(v: Record<string, any>): ComboOut | null {
  if (v.status && v.status !== "OK") return null;
  if (v.legalities && v.legalities.commander === false) return null;
  if (v.commander_legal === false) return null;
  const uses = (v.uses ?? []).map((u: any) => ({
    name: u.name ?? u.card?.name,
    oracle_id: u.oid ?? u.card?.oracleId ?? null,
    quantity: u.qty ?? u.quantity ?? 1,
    zones: u.zones ?? u.zoneLocations ?? [],
  }));
  const requires = (v.requires ?? []).map((r: any) => ({ template: r.template?.name ?? r.template, quantity: r.qty ?? r.quantity ?? 1, zones: r.zones ?? r.zoneLocations ?? [] }));
  const produces = (v.produces ?? []).map((p: any) => (typeof p === "string" ? p : p.feature?.name ?? p.name)).filter(Boolean);
  const prereq = [v.easy ?? v.easyPrerequisites, v.notable ?? v.notablePrerequisites].filter(Boolean).join("\n") || null;
  return {
    id: String(v.id),
    identity: colorIdentitySorted(String(v.identity ?? "").toUpperCase().replace(/[^WUBRG]/g, "").split("") as never),
    uses,
    requires,
    produces,
    prerequisites: prereq,
    steps: v.description ?? null,
    mana: v.mana ?? v.manaNeeded ?? null,
    bracket: v.bracket ?? v.bracketTag ?? null,
    popularity: typeof v.popularity === "number" ? v.popularity : null,
  };
}

async function* variants(src: string): AsyncGenerator<Record<string, any>> {
  // The official bulk file is {"timestamp":..., "variants":[...]} on few lines; it fits in memory on a PC.
  if (src.endsWith(".json") || src.endsWith(".json.gz")) {
    let text = "";
    for await (const line of await openLines(src)) text += line + "\n";
    const body = JSON.parse(text);
    for (const v of Array.isArray(body) ? body : body.variants ?? []) yield v;
    return;
  }
  yield* objects<Record<string, any>>(src);
}

async function main() {
  const out = arg("out") ?? "build/catalog";
  let oracleSrc = arg("oracle") ?? "auto";
  let defaultSrc = arg("default") ?? "auto";
  const spellbookSrc = arg("spellbook");
  let sourceUpdated = new Date().toISOString();
  if (oracleSrc === "auto") {
    const b = await bulkUrl("oracle_cards");
    oracleSrc = b.url;
    sourceUpdated = b.updated_at;
  }
  if (defaultSrc === "auto") defaultSrc = (await bulkUrl("default_cards")).url;

  if (existsSync(out)) for (const f of readdirSync(out)) if (f.endsWith(".sql")) rmSync(join(out, f));
  mkdirSync(out, { recursive: true });

  const upsert = process.argv.includes("--upsert");
  const reset = createWriteStream(join(out, "000_reset.sql"));
  reset.write(
    upsert
      ? "-- upsert mode: rows are replaced in place\nSELECT 1;\n"
      : [
          "DELETE FROM cards_fts;",
          "DELETE FROM cards;",
          "DELETE FROM printings;",
          "DELETE FROM card_names;",
          ...(spellbookSrc ? ["DELETE FROM combo_cards;", "DELETE FROM combos;"] : []),
          "",
        ].join("\n"),
  );
  await new Promise<void>((r) => reset.end(r));
  const verb = upsert ? "INSERT OR REPLACE" : "INSERT";

  const cardsW = new SqlWriter(out, "100_cards",
    `${verb} INTO cards (oracle_id,name,mv,type_line,color_identity,colors,legalities_commander,oracle_text,keywords,pow,tou,loy,price_usd,price_eur,price_tix,is_commander_eligible,is_game_changer,card)`);
  // FTS has no unique key, so it is rebuilt in one file even in upsert mode.
  const ftsW = new SqlWriter(out, "200_fts", "INSERT INTO cards_fts (oracle_id,name,oracle_text)", upsert ? "DELETE FROM cards_fts;\n" : "");
  const namesW = new SqlWriter(out, "300_names", "INSERT OR IGNORE INTO card_names (name_key,oracle_id,kind)");
  const printW = new SqlWriter(out, "400_printings", `${upsert ? "INSERT OR REPLACE" : "INSERT OR IGNORE"} INTO printings (oracle_id,scryfall_id,set_code,set_name,collector_number,rarity,prices,released_at)`);

  const known = new Set<string>();
  const nameSeen = new Set<string>();
  const addName = (name: string | null | undefined, oid: string, kind: "name" | "face" | "flavor") => {
    const k = nameKey(name);
    if (!k || nameSeen.has(`${k}|${oid}`)) return;
    nameSeen.add(`${k}|${oid}`);
    namesW.add([k, oid, kind]);
  };

  let cardCount = 0;
  console.log(`Reading oracle cards from ${oracleSrc}`);
  for await (const raw of objects<ScryfallCardRaw & { layout?: string; flavor_name?: string }>(oracleSrc)) {
    if (!raw.oracle_id || SKIP_LAYOUTS.has(raw.layout ?? "")) continue;
    const card = mapScryfallCard(raw);
    const cols = projectedColumns(card);
    cardsW.add([
      card.oracle_id, card.name, card.mv, card.type_line, colorIdentitySorted(card.color_identity), cols.colors,
      card.legalities.commander ?? "not_legal", card.oracle_text, cols.keywords, cols.pow, cols.tou, cols.loy,
      cols.price_usd, cols.price_eur, cols.price_tix, cols.is_commander_eligible, cols.is_game_changer,
      JSON.stringify({ ...card, printings: [] }),
    ]);
    ftsW.add([card.oracle_id, card.name, card.oracle_text]);
    addName(card.name, card.oracle_id, "name");
    const faces = raw.card_faces ?? [];
    if (faces.length > 1) for (const f of faces) addName(f.name, card.oracle_id, "face");
    if (raw.flavor_name) addName(raw.flavor_name, card.oracle_id, "flavor");
    known.add(card.oracle_id);
    cardCount++;
  }
  console.log(`  ${cardCount} cards`);

  let printCount = 0;
  console.log(`Reading printings from ${defaultSrc}`);
  for await (const raw of objects<ScryfallCardRaw & { layout?: string; flavor_name?: string }>(defaultSrc)) {
    if (!raw.oracle_id || !known.has(raw.oracle_id)) continue;
    const p = extractPrinting(raw);
    if (!p) continue;
    printW.add([p.oracle_id, p.scryfall_id, p.set_code.toLowerCase(), p.set_name, p.collector_number.toLowerCase(), p.rarity, p.prices, p.released_at]);
    if (raw.flavor_name) addName(raw.flavor_name, raw.oracle_id, "flavor");
    for (const f of raw.card_faces ?? []) if ((f as { flavor_name?: string }).flavor_name) addName((f as { flavor_name?: string }).flavor_name, raw.oracle_id, "flavor");
    printCount++;
  }
  console.log(`  ${printCount} printings`);

  let comboCount = 0;
  if (spellbookSrc) {
    const combosW = new SqlWriter(out, "500_combos", `${upsert ? "INSERT OR REPLACE" : "INSERT OR IGNORE"} INTO combos (id,identity,card_count,uses,requires,produces,prerequisites,steps,mana_needed,bracket_tag,popularity,is_win)`);
    const linkW = new SqlWriter(out, "510_combo_cards", "INSERT OR IGNORE INTO combo_cards (combo_id,oracle_id)");
    console.log(`Reading combos from ${spellbookSrc}`);
    for await (const v of variants(spellbookSrc)) {
      const c = normalizeVariant(v);
      if (!c || !c.uses.length) continue;
      // Steps can be long; keep each row under D1's statement cap.
      const steps = c.steps && c.steps.length > 6000 ? c.steps.slice(0, 6000) + "…" : c.steps;
      combosW.add([c.id, c.identity, c.uses.length, JSON.stringify(c.uses), JSON.stringify(c.requires), JSON.stringify(c.produces), c.prerequisites, steps, c.mana, c.bracket, c.popularity, c.produces.some((p) => /win the game/i.test(p)) ? 1 : 0]);
      for (const oid of new Set(c.uses.map((u) => u.oracle_id).filter((x): x is string => !!x))) linkW.add([c.id, oid]);
      comboCount++;
    }
    await combosW.close();
    await linkW.close();
    console.log(`  ${comboCount} combos`);
  }

  await Promise.all([cardsW.close(), ftsW.close(), namesW.close(), printW.close()]);
  const snapId = `scryfall-${sourceUpdated.slice(0, 10)}`;
  const snap = createWriteStream(join(out, "900_snapshot.sql"));
  snap.write(
    `UPDATE catalog_snapshots SET is_current = 0;\n` +
      `INSERT OR REPLACE INTO catalog_snapshots (id, source, source_updated_at, card_count, printing_count, is_current) VALUES (${q(snapId)}, ${q(`scryfall:oracle_cards+default_cards${spellbookSrc ? "+spellbook" : ""}`)}, ${q(sourceUpdated)}, ${cardCount}, ${printCount}, 1);\n`,
  );
  await new Promise<void>((r) => snap.end(r));
  console.log(`Wrote ${readdirSync(out).filter((f) => f.endsWith(".sql")).length} SQL files to ${out}. Next: npm run cards:load:remote`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
