// One-time move of your own data (decks, revisions, card pools, proposals, audit log) from
// Cloudflare D1 into the self-hosted SQLite file. Only reads from D1. Card catalog tables
// are not copied; selfhost:refresh rebuilds them from Scryfall and friends.
//
//   CLOUDFLARE_API_TOKEN=... DB_PATH=/var/lib/mtg-deck-planner/mtg.sqlite npm run selfhost:import-d1
//
// The token needs D1 read access (the D1 Edit token for GitHub Actions works). Paste it only
// into the server's terminal, never into a chat.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate } from "./sqlite-migrate.js";
import { openSqlite } from "../src/sqlite-d1.js";

const D1 = "mtg-deck-planner-db";
// Parents before children, for foreign keys.
const TABLES = ["decks", "deck_revisions", "deck_entries", "pools", "pool_cards", "proposals", "proposal_items", "audit_events"];
const dbPath = process.env.DB_PATH ?? "data/mtg.sqlite";
process.env.CLOUDFLARE_ACCOUNT_ID ??= "7ef521bc4d51ffec01f0c8d0f654cb43";

const dir = mkdtempSync(join(tmpdir(), "mtg-d1-"));
const file = join(dir, "private.sql");
const args = ["wrangler", "d1", "export", D1, "--remote", "--no-schema", "--output", file, ...TABLES.flatMap((t) => ["--table", t])];
console.log(`Exporting ${TABLES.join(", ")} from D1 (read only)...`);
const r = spawnSync("npx", args, { stdio: "inherit" });
if (r.status !== 0) {
  console.error("Export failed. Check CLOUDFLARE_API_TOKEN, or run `npx wrangler login` first.");
  process.exit(r.status ?? 1);
}

migrate(dbPath);
const db = openSqlite(dbPath);
const counts = () => Object.fromEntries(TABLES.map((t) => [t, (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n]));
const before = counts();
if (Object.values(before).some((n) => n > 0) && !process.argv.includes("--replace")) {
  console.error(`${dbPath} already has your data (${JSON.stringify(before)}). Re-run with --replace to overwrite it from D1.`);
  process.exit(1);
}
db.exec("PRAGMA foreign_keys = OFF");
db.exec("BEGIN");
try {
  for (const t of [...TABLES].reverse()) db.exec(`DELETE FROM ${t}`);
  db.exec(readFileSync(file, "utf8").replace(/^PRAGMA[^\n]*\n/gm, "").replace(/^(BEGIN TRANSACTION|COMMIT);?\s*$/gim, ""));
  db.exec("COMMIT");
} catch (e) {
  db.exec("ROLLBACK");
  console.error(`Import failed: ${e instanceof Error ? e.message : e}`);
  process.exit(1);
}
db.exec("PRAGMA foreign_keys = ON");
const bad = db.prepare("PRAGMA foreign_key_check").all();
console.log("Imported:", counts());
if (bad.length) console.warn(`Warning: ${bad.length} rows reference missing parents.`);
db.close();
