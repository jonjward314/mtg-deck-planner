// Load the SQL files from build-catalog into the self-hosted SQLite file at $DB_PATH, in order.
//   npm run cards:load:sqlite
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv.find((_a: string, i: number) => process.argv[i - 1] === "--dir") ?? "build/catalog";
const sqlitePath = process.env.DB_PATH ?? "data/mtg.sqlite";

const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
if (!files.length) {
  console.error(`No SQL files in ${dir}. Run npm run cards:build first.`);
  process.exit(1);
}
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
