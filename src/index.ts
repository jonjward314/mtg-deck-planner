// MTG Deck Planner Worker: static UI from ./public, a JSON API at /api for the UI, and an
// MCP server at /mcp for AI assistants. Both call the same tool registry (tools.ts).
// Cloudflare Access protects the whole hostname; authenticate() re-checks the token here.
import { authenticate, type Env } from "./access.js";
import { handleMcp } from "./mcp.js";
import { TOOLS, runTool } from "./tools.js";
import { json, UserError } from "./util.js";
import type { Ctx } from "./decks.js";

const MAX_BODY = 3_000_000;

const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
  "x-frame-options": "DENY",
};

function withHeaders(res: Response): Response {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) out.headers.set(k, v);
  return out;
}

async function readJson(request: Request): Promise<unknown> {
  const len = Number(request.headers.get("content-length") ?? 0);
  if (len > MAX_BODY) throw new UserError("Request is too large. Split the upload into smaller parts.", 413);
  const text = await request.text();
  if (text.length > MAX_BODY) throw new UserError("Request is too large. Split the upload into smaller parts.", 413);
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new UserError("Body must be JSON.");
  }
}

async function handleApi(request: Request, url: URL, ctx: Ctx): Promise<Response> {
  const path = url.pathname.replace(/\/+$/, "");
  if (path === "/api/me") return json({ email: ctx.actor });
  if (path === "/api/tools" && request.method === "GET") {
    return json({ tools: TOOLS.map(({ name, title, description, inputSchema, annotations }) => ({ name, title, description, inputSchema, annotations })) });
  }
  const m = path.match(/^\/api\/tools\/([a-z_]+)$/);
  if (m) {
    if (request.method !== "POST") return json({ error: "Use POST" }, 405, { allow: "POST" });
    // Same-origin check for state-changing calls from the browser.
    const origin = request.headers.get("origin");
    if (origin && origin !== url.origin) return json({ error: "Cross-origin request refused." }, 403);
    const args = await readJson(request);
    return json(await runTool(ctx, m[1]!, args));
  }
  return json({ error: "Not found" }, 404);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const isApi = url.pathname.startsWith("/api/");
    const isMcp = url.pathname === "/mcp" || url.pathname.startsWith("/mcp/");
    if (!isApi && !isMcp) return withHeaders(await env.ASSETS.fetch(request));

    const who = await authenticate(request, env);
    if (!who) return withHeaders(json({ error: "Sign in through Cloudflare Access." }, 401));
    const ctx: Ctx = { db: env.DB, actor: who.email, client: isMcp ? "mcp" : "web" };
    try {
      if (isMcp) return withHeaders(await handleMcp(request, ctx));
      return withHeaders(await handleApi(request, url, ctx));
    } catch (e) {
      if (e instanceof UserError) return withHeaders(json({ error: e.message, detail: e.detail }, e.status));
      console.error("unhandled", e);
      return withHeaders(json({ error: "Something went wrong on the server." }, 500));
    }
  },
} satisfies ExportedHandler<Env>;
