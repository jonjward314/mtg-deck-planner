// Apply migrations/*.sql to the self-hosted SQLite database, tracking them in d1_migrations
// (the same table name wrangler uses), so each migration runs once.
//   npm run selfhost:migrate            (uses $DB_PATH, default ./data/mtg.sqlite)
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { openSqlite } from "../src/sqlite-d1.js";

export function migrate(dbPath: string, dir = "migrations"): string[] {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = openSqlite(dbPath);
  db.exec("CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TEXT NOT NULL DEFAULT (datetime('now')))");
  const done = new Set((db.prepare("SELECT name FROM d1_migrations").all() as { name: string }[]).map((r) => r.name));
  const applied: string[] = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".sql")).sort()) {
    if (done.has(f)) continue;
    db.exec("BEGIN");
    try {
      db.exec(readFileSync(join(dir, f), "utf8"));
      db.prepare("INSERT INTO d1_migrations (name) VALUES (?)").run(f);
      db.exec("COMMIT");
      applied.push(f);
    } catch (e) {
      db.exec("ROLLBACK");
      throw new Error(`Migration ${f} failed: ${e instanceof Error ? e.message : e}`);
    }
  }
  db.close();
  return applied;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const path = process.env.DB_PATH ?? "data/mtg.sqlite";
  const applied = migrate(path);
  console.log(applied.length ? `Applied ${applied.join(", ")} to ${path}.` : `${path} is up to date.`);
}
