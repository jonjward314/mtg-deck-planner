// MCP server (Streamable HTTP, JSON responses, stateless) at /mcp. Same pattern as the
// Kittens project: clients POST JSON-RPC; Cloudflare Access (Managed OAuth for AI
// connectors) sits in front, and index.ts verifies the Access token before this runs.
import { TOOLS, runTool } from "./tools.js";
import { UserError } from "./util.js";
import type { Ctx } from "./decks.js";

const PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];

export const INSTRUCTIONS = `You are helping the owner plan Magic: The Gathering Commander decks with their own collection.

Ground rules (from the project's design):
- The tools own the facts: card text, legality, rules, rulings, color identity, Game Changers, what is owned, prices, curve, mana base, draw odds and combos. Never state those from memory; call a tool. If a tool can't answer, say so.
- You own the reasoning: strategy, synergies, what to cut, and explaining trade-offs in plain words.
- Decks change only through proposals. Use proposal_create with a reason per card; show the user the before/after metrics; call proposal_apply only after the user explicitly says to apply that proposal. Never apply on your own initiative.
- Before analyzing a deck or proposing changes, check deck_note_search for earlier decisions and rejected ideas; don't reargue them without new evidence, and say so if you disagree. Record lasting findings with deck_note_add (kind rejected for ideas turned down, with why), correct them with deck_note_update, and save full analyses with deck_analysis_save. Notes are past judgments, not card facts.
- Imports are two steps: deck_import_preview, show what resolved and what didn't, then deck_import_commit when the user is happy.
- Prefer cards the user owns (card_search owned_only, pool_search, pool_fits_commander) and say what each missing card costs.
- Brackets: the Game Changer count only sets a floor ("lowest_bracket_by_game_changers: 1" means no Game Changers, not a weak deck). Use the strategy section of deck_get and check_list: it reads what the commander turns into value, tags the cards that feed that engine, finds loops between cards and gives a combo-aware bracket range. Judge the deck from that, state which loops are unconfirmed, and say the official page is the authority.
- Draw odds are exact hypergeometric math under stated assumptions; quote the assumptions when they matter.
- Rules questions: call rules_search (or rule_get for a known number or glossary term) and quote the rule numbers you rely on. Card-specific rulings come with card_get.
- Card search uses Scryfall syntax (t:, o:, id<=, mv<=, c:, kw:, usd<, is:commander).
- The collection and decks are private. Don't paste them anywhere outside this conversation.`;

type RpcId = string | number | null;
interface RpcMsg {
  jsonrpc?: string;
  id?: RpcId;
  method?: unknown;
  params?: Record<string, unknown>;
}

const rpcResult = (id: RpcId, result: unknown) => ({ jsonrpc: "2.0", id, result });
const rpcError = (id: RpcId, code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });

const toolList = TOOLS.map(({ name, title, description, inputSchema, annotations }) => ({ name, title, description, inputSchema, annotations }));

async function handleOne(msg: RpcMsg, ctx: Ctx) {
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return rpcError(msg?.id ?? null, -32600, "Invalid request");
  const id = msg.id ?? null;
  const isNotification = msg.id === undefined || msg.id === null;
  const params = msg.params ?? {};
  try {
    switch (msg.method) {
      case "initialize": {
        const want = String(params.protocolVersion ?? "");
        return rpcResult(id, {
          protocolVersion: PROTOCOLS.includes(want) ? want : PROTOCOLS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "mtg-deck-planner", title: "MTG Deck Planner", version: "0.1.0" },
          instructions: INSTRUCTIONS,
        });
      }
      case "notifications/initialized":
      case "notifications/cancelled":
        return null;
      case "ping":
        return rpcResult(id, {});
      case "tools/list":
        return rpcResult(id, { tools: toolList });
      case "tools/call": {
        const name = String(params.name ?? "");
        if (!TOOLS.some((t) => t.name === name)) return rpcError(id, -32602, `Unknown tool ${name}`);
        try {
          const out = await runTool(ctx, name, params.arguments);
          return rpcResult(id, {
            content: [{ type: "text", text: JSON.stringify(out, null, 1) }],
            structuredContent: out && typeof out === "object" && !Array.isArray(out) ? out : undefined,
          });
        } catch (e) {
          const message = e instanceof UserError ? e.message : "Internal error while running the tool.";
          if (!(e instanceof UserError)) console.error(`tool ${name} failed`, e);
          return rpcResult(id, { content: [{ type: "text", text: `Error: ${message}` }], isError: true });
        }
      }
      case "resources/list":
        return rpcResult(id, { resources: [] });
      case "prompts/list":
        return rpcResult(id, { prompts: [] });
      default:
        return isNotification ? null : rpcError(id, -32601, `Method not found: ${msg.method}`);
    }
  } catch (e) {
    console.error("mcp error", e);
    return isNotification ? null : rpcError(id, -32603, "Internal error");
  }
}

export async function handleMcp(request: Request, ctx: Ctx): Promise<Response> {
  if (request.method === "GET") return new Response("This MCP server answers POST requests only.", { status: 405, headers: { allow: "POST" } });
  if (request.method === "DELETE") return new Response(null, { status: 204 });
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json(rpcError(null, -32700, "Parse error"), { status: 400 });
  }
  const batch = Array.isArray(body);
  const msgs = (batch ? body : [body]) as RpcMsg[];
  if (msgs.length > 20) return Response.json(rpcError(null, -32600, "Batch too large"), { status: 400 });
  const replies = [];
  for (const m of msgs) {
    const r = await handleOne(m, ctx);
    if (r) replies.push(r);
  }
  if (!replies.length) return new Response(null, { status: 202 });
  return Response.json(batch ? replies : replies[0], { headers: { "cache-control": "no-store" } });
}
