// Load the SQL files from build-catalog into D1, in order, with wrangler.
//   npm run cards:load:remote      (production D1; needs `npx wrangler login` once on this machine)
//   npm run cards:load:local       (local dev database)
//   npm run cards:load:sqlite      (self-hosted SQLite file at $DB_PATH)
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const dir = process.argv.find((_a: string, i: number) => process.argv[i - 1] === "--dir") ?? "build/catalog";
const target = process.argv.includes("--remote") ? "--remote" : "--local";
const sqlitePath = process.argv.includes("--sqlite") ? (process.env.DB_PATH ?? "data/mtg.sqlite") : null;
const db = "mtg-deck-planner-db";

const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
if (!files.length) {
  console.error(`No SQL files in ${dir}. Run npm run cards:build first.`);
  process.exit(1);
}
if (sqlitePath) {
  // Self-hosted: apply migrations, then run each file in its own transaction.
  const { migrate } = await import("./sqlite-migrate.js");
  const { openSqlite } = await import("../src/sqlite-d1.js");
  migrate(sqlitePath);
  const sql = openSqlite(sqlitePath);
  console.log(`Loading ${files.length} files into ${sqlitePath}.`);
  for (const f of files) {
    const t = Date.now();
    sql.exec("BEGIN");
    try {
      sql.exec(readFileSync(join(dir, f), "utf8"));
      sql.exec("COMMIT");
    } catch (e) {
      sql.exec("ROLLBACK");
      console.error(`Failed on ${f}: ${e instanceof Error ? e.message : e}`);
      process.exit(1);
    }
    console.log(`- ${f} (${((Date.now() - t) / 1000).toFixed(1)}s)`);
  }
  sql.exec("PRAGMA optimize");
  sql.close();
  console.log("Done.");
  process.exit(0);
}
console.log(`Loading ${files.length} files into ${db} (${target.slice(2)}).`);
for (const f of files) {
  console.log(`- ${f}`);
  const r = spawnSync("npx", ["wrangler", "d1", "execute", db, target, "--yes", "--file", join(dir, f)], { stdio: "inherit", shell: process.platform === "win32" });
  if (r.status !== 0) {
    console.error(`Failed on ${f}. Fix the problem and re-run; 000_reset.sql makes a full re-run safe.`);
    process.exit(r.status ?? 1);
  }
}
console.log("Done. Check with the catalog_status tool or GET /api/tools/catalog_status.");
