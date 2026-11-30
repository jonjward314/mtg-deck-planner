// Self-hosted server: runs the same Worker (src/index.ts) on Node with a local SQLite file,
// for a home server behind a Cloudflare Tunnel. Cloudflare Access still guards the hostname
// and the Worker still verifies the Access JWT on every /api and /mcp request.
//
//   DB_PATH=/var/lib/mtg-deck-planner/mtg.sqlite PORT=8787 npm run selfhost:serve
//
// Listens on 127.0.0.1 by default: only cloudflared on the same machine should reach it.
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, resolve } from "node:path";
import { Readable } from "node:stream";
import worker from "../src/index.js";
import type { Env } from "../src/access.js";
import { openSqlite, sqliteD1 } from "../src/sqlite-d1.js";
import { migrate } from "./sqlite-migrate.js";

const ROOT = resolve(new URL("..", import.meta.url).pathname);
const PUBLIC = join(ROOT, "public");
const DB_PATH = process.env.DB_PATH ?? join(ROOT, "data/mtg.sqlite");
const PORT = Number(process.env.PORT ?? 8787);
const HOST = process.env.HOST ?? "127.0.0.1";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
};

/** Headers from public/_headers ("/*" block only), as Workers static assets would add them. */
async function staticHeaders(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const text = await readFile(join(PUBLIC, "_headers"), "utf8").catch(() => "");
  let inAll = false;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (!/^\s/.test(line)) {
      inAll = line.trim() === "/*";
      continue;
    }
    const m = line.trim().match(/^([^:]+):\s*(.*)$/);
    if (inAll && m) out[m[1]!.toLowerCase()] = m[2]!;
  }
  return out;
}

/**
 * Point the page at /app.js?v=<hash of its contents>. Cloudflare keeps .js and .css for
 * hours (its Browser Cache TTL), so a new deploy needs a new address to be picked up.
 */
async function versionAssets(html: string): Promise<string> {
  for (const name of ["app.js", "app.css"]) {
    const hash = createHash("sha256").update(await readFile(join(PUBLIC, name))).digest("hex").slice(0, 12);
    html = html.replace(`"/${name}"`, `"/${name}?v=${hash}"`);
  }
  return html;
}

async function main() {
  const applied = migrate(DB_PATH, join(ROOT, "migrations"));
  if (applied.length) console.log(`Applied migrations: ${applied.join(", ")}`);
  const db = openSqlite(DB_PATH);
  const extraHeaders = await staticHeaders();

  const ASSETS = {
    async fetch(input: Request | string): Promise<Response> {
      const url = new URL(typeof input === "string" ? input : input.url);
      let path = decodeURIComponent(url.pathname);
      if (path.endsWith("/")) path += "index.html";
      const file = normalize(join(PUBLIC, path));
      if (!file.startsWith(PUBLIC) || file.endsWith("_headers")) return new Response("Not found", { status: 404 });
      try {
        const s = await stat(file);
        if (!s.isFile()) throw new Error("not a file");
        const body = file === join(PUBLIC, "index.html") ? await versionAssets(await readFile(file, "utf8")) : await readFile(file);
        return new Response(body, { headers: { "content-type": TYPES[extname(file)] ?? "application/octet-stream", ...extraHeaders } });
      } catch {
        // Like html_handling = auto-trailing-slash: /foo serves /foo.html or /foo/index.html.
        for (const alt of [`${file}.html`, join(file, "index.html")]) {
          try {
            return new Response(await readFile(alt), { headers: { "content-type": TYPES[".html"]!, ...extraHeaders } });
          } catch {}
        }
        return new Response("Not found", { status: 404, headers: { "content-type": "text/plain" } });
      }
    },
  } as unknown as Fetcher;

  const env: Env = {
    DB: sqliteD1(db),
    ASSETS,
    ACCESS_AUD: process.env.ACCESS_AUD ?? "02d77316bce9110d58171d0fcc323d419199e78227c2af722b292fe0c0a9740e",
    ACCESS_TEAM_DOMAIN: process.env.ACCESS_TEAM_DOMAIN ?? "sparkling-mountain-9592.cloudflareaccess.com",
    DEV_BYPASS_ACCESS: process.env.DEV_BYPASS_ACCESS,
  };

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      // cloudflared preserves the public Host header; build the URL the Worker would see.
      const host = req.headers.host ?? `localhost:${PORT}`;
      const proto = host.startsWith("localhost") || host.startsWith("127.0.0.1") ? "http" : "https";
      const url = `${proto}://${host}${req.url ?? "/"}`;
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
      const hasBody = req.method !== "GET" && req.method !== "HEAD";
      const request = new Request(url, { method: req.method, headers, body: hasBody ? (Readable.toWeb(req) as ReadableStream) : undefined, duplex: "half" } as RequestInit);
      const response = await worker.fetch(request as never, env);
      res.statusCode = response.status;
      response.headers.forEach((v, k) => res.setHeader(k, v));
      if (response.body && req.method !== "HEAD") Readable.fromWeb(response.body as never).pipe(res);
      else res.end();
    } catch (e) {
      console.error("request failed", e);
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Something went wrong on the server." }));
    }
  });
  server.listen(PORT, HOST, () => console.log(`MTG Deck Planner on http://${HOST}:${PORT} (database ${DB_PATH})`));
  const stop = () => server.close(() => (db.close(), process.exit(0)));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
