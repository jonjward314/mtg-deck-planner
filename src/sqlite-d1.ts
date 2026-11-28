// The D1 API on a local SQLite file (node:sqlite), so the same Worker code runs self-hosted.
// Used by the Node server (tools/serve.ts), the catalog loader and the tests.
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

function toParam(v: unknown): SQLInputValue {
  if (v === undefined || v === null) return null;
  if (typeof v === "boolean") return v ? 1 : 0;
  return v as SQLInputValue;
}

export interface SqliteD1Options {
  /** Enforce D1's 100-bound-parameter limit (tests keep code portable back to D1). */
  strictParams?: boolean;
}

class Stmt {
  constructor(
    private db: DatabaseSync,
    private sql: string,
    private opts: SqliteD1Options,
    private params: unknown[] = [],
  ) {}
  bind(...params: unknown[]) {
    if (this.opts.strictParams && params.length > 100) throw new Error(`D1 limit: ${params.length} bound parameters`);
    return new Stmt(this.db, this.sql, this.opts, params);
  }
  private rows() {
    return (this.db.prepare(this.sql).all(...this.params.map(toParam)) as Record<string, unknown>[]).map((r) => ({ ...r }));
  }
  async all<T>() {
    return { results: this.rows() as T[], success: true, meta: {} };
  }
  async first<T>(col?: string) {
    const row = this.rows()[0];
    if (!row) return null;
    return (col ? row[col] : row) as T;
  }
  async raw<T>() {
    return this.rows().map((r) => Object.values(r)) as T[];
  }
  async run() {
    const r = this.db.prepare(this.sql).run(...this.params.map(toParam));
    return { success: true, results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
  }
  _execInTx() {
    this.db.prepare(this.sql).run(...this.params.map(toParam));
  }
}

export function sqliteD1(db: DatabaseSync, opts: SqliteD1Options = {}): D1Database {
  return {
    prepare: (sql: string) => new Stmt(db, sql, opts),
    async batch(stmts: Stmt[]) {
      // D1 runs a batch as one transaction.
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

/** Open (or create) the database file with settings suited to one small server. */
export function openSqlite(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  return db;
}
