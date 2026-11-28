// Test support: a D1 stand-in on node:sqlite, and a tiny synthetic catalog built by the
// real catalog builder. Card names here are made up; no private data is used.
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import type { Ctx } from "../src/decks.js";

const ROOT = new URL("..", import.meta.url).pathname;

function toParam(v: unknown): SQLInputValue {
  if (v === undefined || v === null) return null;
  if (typeof v === "boolean") return v ? 1 : 0;
  return v as SQLInputValue;
}

class Stmt {
  constructor(private db: DatabaseSync, private sql: string, private params: unknown[] = []) {}
  bind(...params: unknown[]) {
    // Real D1 refuses more than 100 bound parameters; fail the same way here.
    if (params.length > 100) throw new Error(`D1 limit: ${params.length} bound parameters`);
    return new Stmt(this.db, this.sql, params);
  }
  private exec() {
    return (this.db.prepare(this.sql).all(...this.params.map(toParam)) as Record<string, unknown>[]).map((r) => ({ ...r }));
  }
  async all<T>() {
    return { results: this.exec() as T[], success: true, meta: {} };
  }
  async first<T>(col?: string) {
    const row = this.exec()[0];
    if (!row) return null;
    return (col ? row[col] : row) as T;
  }
  async run() {
    const r = this.db.prepare(this.sql).run(...this.params.map(toParam));
    return { success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
  }
  _execInTx() {
    this.db.prepare(this.sql).all(...this.params.map(toParam));
  }
}

export function fakeD1(db: DatabaseSync): D1Database {
  return {
    prepare: (sql: string) => new Stmt(db, sql),
    async batch(stmts: Stmt[]) {
      db.exec("BEGIN");
      try {
        for (const s of stmts) s._execInTx();
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
      return stmts.map(() => ({ success: true, results: [], meta: {} }));
    },
    async exec(sql: string) {
      db.exec(sql);
      return { count: 0, duration: 0 };
    },
  } as unknown as D1Database;
}

let n = 0;
const oid = (name: string) => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}-${name}`.slice(0, 36);

function card(name: string, o: Record<string, unknown>) {
  const id = oid(name);
  return { object: "card", layout: "normal", oracle_id: id, id: `p-${id}`, name, legalities: { commander: "legal" }, prices: { usd: "0.25" }, keywords: [], colors: [], color_identity: [], cmc: 0, mana_cost: "", oracle_text: "", set: "TST", set_name: "Test Set", collector_number: String(n), rarity: "common", ...o };
}

export const FIXTURE = [
  card("Vexa, Test Tyrant", { type_line: "Legendary Creature — Human Wizard", mana_cost: "{U}{B}{R}", cmc: 3, colors: ["U", "B", "R"], color_identity: ["U", "B", "R"], power: "3", toughness: "3", oracle_text: "Whenever you cast a noncreature spell, draw a card.", prices: { usd: "1.50" } }),
  card("Island", { type_line: "Basic Land — Island", oracle_text: "({T}: Add {U}.)", produced_mana: ["U"], color_identity: ["U"] }),
  card("Swamp", { type_line: "Basic Land — Swamp", oracle_text: "({T}: Add {B}.)", produced_mana: ["B"], color_identity: ["B"] }),
  card("Mountain", { type_line: "Basic Land — Mountain", oracle_text: "({T}: Add {R}.)", produced_mana: ["R"], color_identity: ["R"] }),
  card("Testing Ring", { type_line: "Artifact", mana_cost: "{1}", cmc: 1, oracle_text: "{T}: Add {C}{C}.", produced_mana: ["C"], prices: { usd: "2.00" } }),
  card("Gilded Test Crypt", { type_line: "Artifact", mana_cost: "{0}", cmc: 0, oracle_text: "{T}: Add {C}{C}.", produced_mana: ["C"], game_changer: true, prices: { usd: "150.00" } }),
  card("Forest Sprite Elf", { type_line: "Creature — Elf Druid", mana_cost: "{G}", cmc: 1, colors: ["G"], color_identity: ["G"], power: "1", toughness: "1", oracle_text: "{T}: Add {G}.", produced_mana: ["G"] }),
  card("Loop Engine", { type_line: "Artifact", mana_cost: "{2}{U}", cmc: 3, colors: ["U"], color_identity: ["U"], oracle_text: "Whenever an artifact enters, untap target permanent." }),
  card("Loop Partner", { type_line: "Creature — Construct", mana_cost: "{2}{B}", cmc: 3, colors: ["B"], color_identity: ["B"], power: "2", toughness: "2", oracle_text: "Sacrifice an artifact: Draw a card." }),
  card("Burn Bolt", { type_line: "Instant", mana_cost: "{R}", cmc: 1, colors: ["R"], color_identity: ["R"], oracle_text: "Burn Bolt deals 3 damage to any target." }),
  {
    ...card("Fire Test // Ice Test", { type_line: "Instant // Instant", mana_cost: "{1}{R} // {1}{U}", cmc: 4, colors: ["U", "R"], color_identity: ["U", "R"], oracle_text: "" }),
    layout: "split",
    card_faces: [
      { name: "Fire Test", mana_cost: "{1}{R}", type_line: "Instant", oracle_text: "Fire Test deals 2 damage divided as you choose.", colors: ["R"] },
      { name: "Ice Test", mana_cost: "{1}{U}", type_line: "Instant", oracle_text: "Tap target permanent. Draw a card.", colors: ["U"] },
    ],
  },
  card("Banned Test Card", { type_line: "Sorcery", mana_cost: "{B}", cmc: 1, colors: ["B"], color_identity: ["B"], legalities: { commander: "banned" } }),
  card("Pip, Test Wanderer", { type_line: "Legendary Creature — Halfling", mana_cost: "{W}", cmc: 1, colors: ["W"], color_identity: ["W"], power: "1", toughness: "2", oracle_text: "Partner with Tam, Test Gardener (When this creature enters, target player may put Tam into their hand from their library, then shuffle.)" }),
  card("Tam, Test Gardener", { type_line: "Legendary Creature — Halfling", mana_cost: "{G}", cmc: 1, colors: ["G"], color_identity: ["G"], power: "1", toughness: "1", oracle_text: "Partner with Pip, Test Wanderer (When this creature enters, target player may put Pip into their hand from their library, then shuffle.)" }),
  card("Treasure Test Token", { layout: "token", type_line: "Token Artifact — Treasure" }),
];

export const byName = (name: string) => FIXTURE.find((c) => c.name === name)!;

/** Run the real builder on the fixture, apply the migration and the generated SQL. */
export function buildTestDb(): { db: DatabaseSync; d1: D1Database; ctx: Ctx; outDir: string } {
  const dir = mkdtempSync(join(tmpdir(), "mtgdp-"));
  writeFileSync(join(dir, "oracle.jsonl"), FIXTURE.map((c) => JSON.stringify(c)).join("\n"));
  // default_cards as Scryfall formats it: a JSON array, one object per line.
  writeFileSync(join(dir, "default.json"), "[\n" + FIXTURE.map((c) => JSON.stringify(c)).join(",\n") + "\n]\n");
  const loopEngine = byName("Loop Engine");
  const loopPartner = byName("Loop Partner");
  writeFileSync(
    join(dir, "variants.jsonl"),
    [
      { id: "1-2", status: "OK", identity: "UB", popularity: 10, bracket: "E", uses: [{ oid: loopEngine.oracle_id, name: loopEngine.name, qty: 1 }, { oid: loopPartner.oracle_id, name: loopPartner.name, qty: 1 }], requires: [{ template: "An artifact token maker", qty: 1 }], produces: ["Infinite card draw"], description: "Loop." },
      { id: "1-3", status: "OK", identity: "UG", popularity: 5, bracket: "E", uses: [{ oid: loopEngine.oracle_id, name: loopEngine.name, qty: 1 }, { oid: byName("Forest Sprite Elf").oracle_id, name: "Forest Sprite Elf", qty: 1 }], requires: [], produces: ["Win the game"], description: "Win." },
    ]
      .map((v) => JSON.stringify(v))
      .join("\n"),
  );
  const outDir = join(dir, "out");
  execFileSync(process.execPath, ["--import", "tsx", join(ROOT, "tools/build-catalog.ts"), "--oracle", join(dir, "oracle.jsonl"), "--default", join(dir, "default.json"), "--spellbook", join(dir, "variants.jsonl"), "--out", outDir], { cwd: ROOT, stdio: "pipe" });

  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(join(ROOT, "migrations/0001_init.sql"), "utf8"));
  for (const f of readdirSync(outDir).filter((x) => x.endsWith(".sql")).sort()) db.exec(readFileSync(join(outDir, f), "utf8"));
  const d1 = fakeD1(db);
  return { db, d1, ctx: { db: d1, actor: "owner@example.com", client: "web" }, outDir };
}

export const TEST_DECK = `Commander
1 Vexa, Test Tyrant (TST) 1

Deck
30 Island
30 Swamp
30 Mountain
1 Testing Ring
1 Loop Engine
1 Burn Bolt
1 Fire Test // Ice Test
4 Island
1 Swamp
`;
