// One tool registry shared by the MCP server and the web API, so the phone UI and an AI
// assistant run exactly the same deterministic code.
import { cardsByIds, catalogStatus, getCard, searchCards } from "./catalog.js";
import { deckCombos } from "./combos.js";
import { getRule, searchRules } from "./rules.js";
import { parseDecklist } from "./decklist.js";
import { resolveLines, suggestionsFor } from "./resolve.js";
import { analyze, validate, type Entry } from "./analysis.js";
import { assessStrategy } from "./strategy.js";
import * as decks from "./decks.js";
import * as pools from "./pools.js";
import * as knowledge from "./knowledge.js";
import { UserError, type Zone, ZONES } from "./util.js";
import type { Ctx } from "./decks.js";

type Args = Record<string, unknown>;
type Schema = Record<string, unknown>;

export interface Tool {
  name: string;
  title: string;
  description: string;
  inputSchema: Schema;
  annotations: { readOnlyHint: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint: false };
  run: (ctx: Ctx, args: Args) => Promise<unknown>;
}

const S = (properties: Record<string, Schema>, required: string[] = []): Schema => ({ type: "object", properties, required, additionalProperties: false });
const str = (description: string): Schema => ({ type: "string", description });
const int = (description: string): Schema => ({ type: "integer", description });
const bool = (description: string): Schema => ({ type: "boolean", description });
const strList = (description: string): Schema => ({ type: "array", items: { type: "string" }, description });
const noteKindSchema: Schema = { type: "string", enum: [...knowledge.NOTE_KINDS] };
const RO = { readOnlyHint: true, openWorldHint: false } as const;
const RW = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, openWorldHint: false } as const;

// Argument helpers: tolerant of what assistants send, strict about what reaches SQL.
function s(a: Args, k: string, required = false): string | undefined {
  const v = a[k];
  if (v === undefined || v === null || v === "") {
    if (required) throw new UserError(`Missing "${k}".`);
    return undefined;
  }
  return String(v);
}
function n(a: Args, k: string): number | undefined {
  const v = a[k];
  if (v === undefined || v === null || v === "") return undefined;
  const x = Number(v);
  if (!Number.isFinite(x)) throw new UserError(`"${k}" must be a number.`);
  return Math.trunc(x);
}
function b(a: Args, k: string): boolean | undefined {
  const v = a[k];
  if (v === undefined || v === null) return undefined;
  return v === true || v === "true" || v === 1 || v === "1";
}
function list(a: Args, k: string): string[] | undefined {
  const v = a[k];
  if (v === undefined || v === null || v === "") return undefined;
  if (Array.isArray(v)) return v.map(String).filter(Boolean);
  // Newlines only: card names contain commas ("Vexa, Test Tyrant").
  return String(v).split(/\n/).map((x) => x.trim()).filter(Boolean);
}

/** Validate and analyze a pasted list without saving anything. */
async function checkList(ctx: Ctx, text: string) {
  const { entries: lines, report } = parseDecklist(text);
  if (!lines.length) throw new UserError("No card lines found in that text.");
  const res = await resolveLines(ctx.db, lines.map((l) => ({ name: l.name, set: l.set, number: l.number })));
  const entries: Entry[] = [];
  const unresolved: string[] = [];
  lines.forEach((l, i) => {
    const id = res[i]!.oracle_id;
    if (id) entries.push({ oracle_id: id, zone: l.zone, qty: l.quantity });
    else unresolved.push(l.name);
  });
  const cards = await cardsByIds(ctx.db, entries.map((e) => e.oracle_id));
  const validation = validate(entries, cards);
  const combos = await deckCombos(ctx.db, entries.filter((e) => e.zone !== "maybe").map((e) => e.oracle_id), { identity: validation.color_identity || undefined });
  return {
    unresolved,
    suggestions: await suggestionsFor(ctx.db, unresolved),
    unparsed: report.filter((r) => r.kind === "unparsed"),
    validation,
    analysis: analyze(entries, cards),
    combos,
    strategy: assessStrategy(entries, cards, combos),
  };
}

const SEARCH_HELP =
  "Scryfall syntax: t:creature, o:\"draw a card\", id<=ub (fits a Dimir commander), c:r, mv<=3, pow>=4, is:commander, kw:flying, usd<5, r:rare, set:fin. Combine with spaces (AND), 'or', parentheses and - for NOT.";

export const TOOLS: Tool[] = [
  {
    name: "catalog_status",
    title: "Card catalog status",
    description: "Which Scryfall snapshot is loaded and how many cards it has. Check this first if card lookups come back empty.",
    inputSchema: S({}),
    annotations: RO,
    run: (ctx) => catalogStatus(ctx.db),
  },
  {
    name: "card_search",
    title: "Search cards",
    description: `Search the full card catalog (Commander-legal by default). ${SEARCH_HELP} Each result shows how many copies you own.`,
    inputSchema: S({
      query: str("Scryfall-syntax query"),
      name: str("Part of a card name, matched as you'd type it; combines with query"),
      order: str("name, mv, price, released or owned (default name)"),
      descending: bool("Reverse the order, e.g. most expensive first"),
      limit: int("Max results (default 25, max 100)"),
      offset: int("For paging: next_offset from the previous call"),
      owned_only: bool("Only cards you own"),
      include_illegal: bool("Include cards not legal in Commander"),
    }, ["query"]),
    annotations: RO,
    run: (ctx, a) => searchCards(ctx.db, s(a, "query") ?? "", { order: s(a, "order"), descending: b(a, "descending"), name: s(a, "name"), limit: n(a, "limit"), offset: n(a, "offset"), ownedOnly: b(a, "owned_only"), legalOnly: !b(a, "include_illegal") }),
  },
  {
    name: "card_get",
    title: "Get a card",
    description: "Full Oracle data for one card by name or oracle id: text, legality, Game Changer flag, roles, printings, prices, official rulings, and how many you own.",
    inputSchema: S({ card: str("Card name or oracle id") }, ["card"]),
    annotations: RO,
    run: async (ctx, a) => {
      const c = await getCard(ctx.db, s(a, "card", true)!);
      if (!c) throw new UserError(`No card called "${a.card}". Try card_search.`, 404);
      return c;
    },
  },
  {
    name: "rules_search",
    title: "Search the Comprehensive Rules",
    description:
      "Search the official Magic Comprehensive Rules and glossary by question, keyword or rule number (e.g. 'commander damage', 'partner', 'what happens when my commander dies', '903.9'). Returns the exact rule text with rule numbers, best match first. Use it for every rules question and cite the numbers; never answer rules from memory.",
    inputSchema: S({ query: str("Question, keyword(s) or rule number"), limit: int("Max results (default 8, max 25)") }, ["query"]),
    annotations: RO,
    run: (ctx, a) => searchRules(ctx.db, s(a, "query", true)!, n(a, "limit") ?? 8),
  },
  {
    name: "rule_get",
    title: "Get a rule",
    description: "One Comprehensive Rules entry by number (702.124 returns Partner with all its subrules; 903 returns the Commander section's rules) or a glossary term ('Commander tax'). Includes related rule numbers to follow.",
    inputSchema: S({ rule: str("Rule number like 903.9 or 702.124a, or a glossary term") }, ["rule"]),
    annotations: RO,
    run: (ctx, a) => getRule(ctx.db, s(a, "rule", true)!),
  },
  {
    name: "check_list",
    title: "Check a pasted list",
    description: "Validate and analyze a pasted decklist without saving it: legality, color identity, Game Changers, curve, mana base, roles, exact draw odds, combos and a strategy read (commander engine, token economy, loops, combo-aware bracket range).",
    inputSchema: S({ text: str("Decklist text (Moxfield/Archidekt/MTGA style; mark the commander with a Commander section or '<- Commander')") }, ["text"]),
    annotations: RO,
    run: (ctx, a) => checkList(ctx, s(a, "text", true)!),
  },
  {
    name: "deck_list",
    title: "List decks",
    description: "Your saved decks with commander, card count, built flag and pending proposals.",
    inputSchema: S({ include_archived: bool("Include archived decks") }),
    annotations: RO,
    run: (ctx, a) => decks.listDecks(ctx, b(a, "include_archived")),
  },
  {
    name: "deck_get",
    title: "Get a deck",
    description: "One deck at its current (or a given) revision: every card with owned/missing counts, validation, missing-card cost, and (by default) full analysis with draw odds, combos and a strategy read (what the commander converts, which cards feed it, loops, combo-aware bracket range). Also lists the titles of saved notes under knowledge; read them with deck_note_search.",
    inputSchema: S({ deck_id: str("Deck id"), revision: int("Revision (default current)"), include_analysis: bool("Default true") }, ["deck_id"]),
    annotations: RO,
    run: async (ctx, a) => {
      const id = s(a, "deck_id", true)!;
      const deck = await decks.getDeck(ctx, id, { revision: n(a, "revision"), include_analysis: b(a, "include_analysis") });
      return { ...deck, knowledge: await knowledge.deckKnowledge(ctx, id) };
    },
  },
  {
    name: "deck_import_preview",
    title: "Preview a deck import",
    description: "Parse and resolve a pasted decklist and hold it for review. Nothing is saved as a deck until deck_import_commit. Pass deck_id to re-import into an existing deck as a new revision.",
    inputSchema: S({ text: str("Decklist text"), name: str("Deck name (default: commander name)"), deck_id: str("Existing deck to replace with this list"), commander: strList("Commander name(s), when the list doesn't mark them") }, ["text"]),
    annotations: RW,
    run: (ctx, a) => decks.previewDeckImport(ctx, { text: s(a, "text", true)!, name: s(a, "name"), deck_id: s(a, "deck_id"), commander: list(a, "commander") }),
  },
  {
    name: "deck_import_commit",
    title: "Save a previewed import",
    description: "Save a reviewed import preview as a new deck (or a new revision). Retrying the same preview is safe. Only commit after the user has seen the preview.",
    inputSchema: S({ preview_id: str("From deck_import_preview"), name: str("Override the deck name"), is_built: bool("The deck is physically built, so its cards count as owned") }, ["preview_id"]),
    annotations: { ...RW, idempotentHint: true },
    run: (ctx, a) => decks.commitDeckImport(ctx, { preview_id: s(a, "preview_id", true)!, name: s(a, "name"), is_built: b(a, "is_built") }),
  },
  {
    name: "deck_update",
    title: "Update deck details",
    description: "Rename, mark built/unbuilt, archive, or set intent (goals, budget, target bracket, protected cards, notes). Doesn't change the card list; use proposals for that.",
    inputSchema: S({ deck_id: str("Deck id"), name: str("New name"), is_built: bool("Physically built"), archived: bool("Archived"), intent: { type: "object", description: "Merged into the deck's intent, e.g. {\"bracket\":3,\"budget_usd\":50,\"protected\":[\"Kefka, Court Mage\"]}" } }, ["deck_id"]),
    annotations: RW,
    run: (ctx, a) => decks.updateDeckMeta(ctx, s(a, "deck_id", true)!, { name: s(a, "name"), is_built: b(a, "is_built"), archived: b(a, "archived"), intent: a.intent && typeof a.intent === "object" ? (a.intent as Record<string, unknown>) : undefined }),
  },
  {
    name: "deck_revisions",
    title: "Deck history",
    description: "All revisions of a deck (each import or applied proposal makes one; old ones are never changed).",
    inputSchema: S({ deck_id: str("Deck id") }, ["deck_id"]),
    annotations: RO,
    run: (ctx, a) => decks.listRevisions(ctx, s(a, "deck_id", true)!),
  },
  {
    name: "deck_diff",
    title: "Compare revisions",
    description: "Cards added and removed between two revisions of a deck.",
    inputSchema: S({ deck_id: str("Deck id"), from: int("Older revision"), to: int("Newer revision") }, ["deck_id", "from", "to"]),
    annotations: RO,
    run: (ctx, a) => decks.diffRevisions(ctx, s(a, "deck_id", true)!, n(a, "from")!, n(a, "to")!),
  },
  {
    name: "deck_export",
    title: "Export a deck",
    description: "Plain-text decklist (Moxfield/Archidekt import format) for a revision.",
    inputSchema: S({ deck_id: str("Deck id"), revision: int("Default current"), with_printings: bool("Include (SET) number; default true") }, ["deck_id"]),
    annotations: RO,
    run: (ctx, a) => decks.exportDeck(ctx, s(a, "deck_id", true)!, n(a, "revision"), b(a, "with_printings") ?? true),
  },
  {
    name: "proposal_create",
    title: "Propose deck changes",
    description: "Propose adds and cuts against the deck's current revision, each with a reason. Returns validation of the resulting list and key metrics before and after (lands, ramp, curve, odds, roles, price). The deck does not change until the user applies it.",
    inputSchema: S({
      deck_id: str("Deck id"),
      base_revision: int("The revision you read (default current); stale proposals are refused"),
      title: str("Short summary, e.g. 'More cheap ramp'"),
      rationale: str("Why, in a few sentences"),
      items: {
        type: "array",
        description: "Changes",
        items: { type: "object", properties: { action: { type: "string", enum: ["add", "cut"] }, card: str("Card name or oracle id"), qty: int("Default 1"), zone: { type: "string", enum: [...ZONES] }, reason: str("Why this card") }, required: ["action", "card"] },
      },
    }, ["deck_id", "items"]),
    annotations: RW,
    run: (ctx, a) =>
      decks.createProposal(ctx, {
        deck_id: s(a, "deck_id", true)!,
        base_revision: n(a, "base_revision"),
        title: s(a, "title"),
        rationale: s(a, "rationale"),
        items: (Array.isArray(a.items) ? a.items : []) as decks.ProposalItemInput[],
      }),
  },
  {
    name: "proposal_get",
    title: "Get a proposal",
    description: "A proposal with its items, validation and whether it's stale (the deck moved on).",
    inputSchema: S({ proposal_id: str("Proposal id") }, ["proposal_id"]),
    annotations: RO,
    run: (ctx, a) => decks.getProposal(ctx, s(a, "proposal_id", true)!),
  },
  {
    name: "proposal_list",
    title: "List proposals",
    description: "Proposals, optionally for one deck and/or one status (pending, applied, rejected).",
    inputSchema: S({ deck_id: str("Deck id"), status: { type: "string", enum: ["pending", "applied", "rejected"] } }),
    annotations: RO,
    run: (ctx, a) => decks.listProposals(ctx, s(a, "deck_id"), s(a, "status")),
  },
  {
    name: "proposal_apply",
    title: "Apply a proposal",
    description: "Apply a pending proposal as a new deck revision. Only call this when the user has explicitly said to apply this proposal. Refused if the deck changed since the proposal was made.",
    inputSchema: S({ proposal_id: str("Proposal id"), expected_revision: int("The deck revision the user approved against") }, ["proposal_id"]),
    annotations: { ...DESTRUCTIVE, idempotentHint: true },
    run: (ctx, a) => decks.applyProposal(ctx, s(a, "proposal_id", true)!, n(a, "expected_revision")),
  },
  {
    name: "proposal_reject",
    title: "Reject a proposal",
    description: "Mark a pending proposal rejected.",
    inputSchema: S({ proposal_id: str("Proposal id") }, ["proposal_id"]),
    annotations: RW,
    run: (ctx, a) => decks.rejectProposal(ctx, s(a, "proposal_id", true)!),
  },
  {
    name: "deck_note_add",
    title: "Record a deck note",
    description: "Save a lasting observation, decision, rejected idea or open question about a deck, with the reasoning. Record why a card or line was rejected so it isn't debated again.",
    inputSchema: S({ deck_id: str("Deck id"), kind: noteKindSchema, title: str("One-line finding"), body: str("Reasoning and evidence"), cards: strList("Card names or oracle ids this is about"), tags: strList("Optional tags, e.g. mana, combo"), revision: int("Deck revision it applies to (default current)") }, ["deck_id", "kind", "title"]),
    annotations: RW,
    run: (ctx, a) => knowledge.addNote(ctx, { deck_id: s(a, "deck_id", true)!, kind: s(a, "kind"), title: s(a, "title"), body: s(a, "body"), cards: list(a, "cards"), tags: list(a, "tags"), revision: n(a, "revision") }),
  },
  {
    name: "deck_note_search",
    title: "Search deck notes",
    description: "Earlier findings, decisions and rejected ideas. Check before analyzing a deck or proposing changes. Filter by deck, words, card, kind or tag.",
    inputSchema: S({ deck_id: str("Deck id (default all decks)"), query: str("Words that must appear in the title or body"), card: str("Notes about this card"), kind: noteKindSchema, tag: str("Notes with this tag"), include_inactive: bool("Include superseded and retracted notes"), limit: int("Default 25, max 100"), offset: int("Paging") }),
    annotations: RO,
    run: (ctx, a) => knowledge.searchNotes(ctx, { deck_id: s(a, "deck_id"), query: s(a, "query"), card: s(a, "card"), kind: s(a, "kind"), tag: s(a, "tag"), include_inactive: b(a, "include_inactive"), limit: n(a, "limit"), offset: n(a, "offset") }),
  },
  {
    name: "deck_note_update",
    title: "Correct or retract a note",
    description: "Supersede an earlier note with a corrected one (fields you leave out carry over), or retract it. The old version is kept. Always give the reason.",
    inputSchema: S({ note_id: str("Note id"), reason: str("Why it changed"), retract: bool("Withdraw the note instead of correcting it"), kind: noteKindSchema, title: str("Corrected title"), body: str("Corrected reasoning"), cards: strList("Replacement card list"), tags: strList("Replacement tags") }, ["note_id", "reason"]),
    annotations: RW,
    run: (ctx, a) =>
      knowledge.updateNote(ctx, {
        note_id: s(a, "note_id", true)!,
        reason: s(a, "reason"),
        retract: b(a, "retract"),
        kind: s(a, "kind"),
        title: s(a, "title"),
        // An empty string or list is a real correction (clear the field); absent means keep.
        body: a.body === undefined || a.body === null ? undefined : String(a.body),
        cards: a.cards === undefined || a.cards === null ? undefined : (list(a, "cards") ?? []),
        tags: a.tags === undefined || a.tags === null ? undefined : (list(a, "tags") ?? []),
      }),
  },
  {
    name: "deck_analysis_save",
    title: "Save an analysis",
    description: "Keep a structured analysis of one deck revision. The app records its own computed metrics alongside your summary and findings.",
    inputSchema: S({ deck_id: str("Deck id"), revision: int("Revision analyzed (default current)"), kind: str("e.g. general, mana, power, combo"), title: str("Short title"), summary: str("Conclusions in plain words"), findings: { type: "object", description: "Structured results, e.g. {\"strengths\":[],\"weaknesses\":[]}" } }, ["deck_id", "title"]),
    annotations: RW,
    run: (ctx, a) => knowledge.saveAnalysis(ctx, { deck_id: s(a, "deck_id", true)!, revision: n(a, "revision"), kind: s(a, "kind"), title: s(a, "title"), summary: s(a, "summary"), findings: a.findings && typeof a.findings === "object" && !Array.isArray(a.findings) ? (a.findings as Record<string, unknown>) : undefined }),
  },
  {
    name: "deck_analysis_history",
    title: "Analysis history",
    description: "Saved analyses of a deck, newest revision first, each with the metrics computed then, for comparing revisions. outdated means the deck has changed since.",
    inputSchema: S({ deck_id: str("Deck id"), kind: str("Only this kind"), limit: int("Default 20, max 50") }, ["deck_id"]),
    annotations: RO,
    run: (ctx, a) => knowledge.analysisHistory(ctx, { deck_id: s(a, "deck_id", true)!, kind: s(a, "kind"), limit: n(a, "limit") }),
  },
  {
    name: "combos_for_cards",
    title: "Find combos",
    description: "Commander Spellbook combos fully present in, or one card away from, a set of cards. Combos that also need a template (e.g. 'a sacrifice outlet') list it under requires.",
    inputSchema: S({ cards: strList("Card names or oracle ids"), identity: str("Only combos inside this color identity, e.g. UBR") }, ["cards"]),
    annotations: RO,
    run: async (ctx, a) => {
      const refs = list(a, "cards") ?? [];
      const res = await resolveLines(ctx.db, refs.map((name) => ({ name })));
      const ids = await cardsByIds(ctx.db, refs);
      const oids = refs.map((r, i) => (ids.has(r) ? r : res[i]!.oracle_id)).filter((x): x is string => !!x);
      return deckCombos(ctx.db, oids, { identity: s(a, "identity")?.toUpperCase() });
    },
  },
  {
    name: "pool_list",
    title: "List card pools",
    description: "Your card pools (collection, binders, bulk, wishlists) with card counts.",
    inputSchema: S({}),
    annotations: RO,
    run: (ctx) => pools.listPools(ctx),
  },
  {
    name: "pool_create",
    title: "Create a card pool",
    description: "Make a new pool. Wishlists don't count as owned.",
    inputSchema: S({ name: str("Pool name"), kind: { type: "string", enum: ["collection", "binder", "bulk", "wishlist", "other"] }, counts_as_owned: bool("Default true except wishlists"), notes: str("Notes") }, ["name"]),
    annotations: RW,
    run: (ctx, a) => pools.createPool(ctx, { name: s(a, "name", true)!, kind: s(a, "kind"), counts_as_owned: b(a, "counts_as_owned"), notes: s(a, "notes") }),
  },
  {
    name: "pool_update",
    title: "Update a card pool",
    description: "Rename a pool, change its kind, notes, or whether it counts as owned.",
    inputSchema: S({ pool_id: str("Pool id"), name: str("Name"), kind: { type: "string", enum: ["collection", "binder", "bulk", "wishlist", "other"] }, counts_as_owned: bool("Counts as owned"), notes: str("Notes") }, ["pool_id"]),
    annotations: RW,
    run: (ctx, a) => pools.updatePool(ctx, s(a, "pool_id", true)!, { name: s(a, "name"), kind: s(a, "kind"), counts_as_owned: b(a, "counts_as_owned"), notes: s(a, "notes") }),
  },
  {
    name: "pool_delete",
    title: "Delete a card pool",
    description: "Delete a pool and all its cards. Can't be undone; only call when the user asked, with confirm: true.",
    inputSchema: S({ pool_id: str("Pool id"), confirm: bool("Must be true") }, ["pool_id", "confirm"]),
    annotations: DESTRUCTIVE,
    run: (ctx, a) => pools.deletePool(ctx, s(a, "pool_id", true)!, b(a, "confirm") === true),
  },
  {
    name: "pool_import",
    title: "Import cards into a pool",
    description: `Add cards to a pool from a CSV export (ManaBox, Moxfield, Archidekt, Deckbox, Dragon Shield) or a plain list. Up to ${pools.MAX_POOL_CHUNK_ROWS} rows per call. mode "replace" clears the pool first. Returns unresolved lines with suggestions.`,
    inputSchema: S({ pool_id: str("Pool id"), text: str("CSV or list text"), mode: { type: "string", enum: ["append", "replace"] }, header: str("CSV header line, for chunks after the first") }, ["pool_id", "text"]),
    annotations: RW,
    run: (ctx, a) => pools.importPoolChunk(ctx, { pool_id: s(a, "pool_id", true)!, text: s(a, "text", true)!, mode: s(a, "mode") === "replace" ? "replace" : "append", header: s(a, "header") }),
  },
  {
    name: "pool_stats",
    title: "Card pool analytics",
    description: "Analytics over your pools (default: everything owned): totals and value, color identity, card types, curve, most valuable cards, Game Changers, commander candidates.",
    inputSchema: S({ pool_ids: strList("Limit to these pools") }),
    annotations: RO,
    run: (ctx, a) => pools.poolStats(ctx, list(a, "pool_ids")),
  },
  {
    name: "pool_search",
    title: "Search your cards",
    description: `Search only cards in your pools (default: everything owned). ${SEARCH_HELP}`,
    inputSchema: S({ query: str("Scryfall-syntax query"), name: str("Part of a card name; combines with query"), pool_ids: strList("Limit to these pools"), order: str("name, mv, price, released or owned"), descending: bool("Reverse the order"), limit: int("Default 25"), offset: int("Paging"), include_illegal: bool("Include non-Commander-legal") }, ["query"]),
    annotations: RO,
    run: (ctx, a) => pools.searchPool(ctx, s(a, "query") ?? "", { poolIds: list(a, "pool_ids"), order: s(a, "order"), descending: b(a, "descending"), name: s(a, "name"), limit: n(a, "limit"), offset: n(a, "offset"), legalOnly: !b(a, "include_illegal") }),
  },
  {
    name: "pool_fits_commander",
    title: "What can I build for this commander?",
    description: "How well your pool supports a commander: owned cards in its color identity by role, lands, and combos you have or nearly have.",
    inputSchema: S({ commander: str("Commander name"), pool_ids: strList("Limit to these pools") }, ["commander"]),
    annotations: RO,
    run: (ctx, a) => pools.poolFitsCommander(ctx, s(a, "commander", true)!, list(a, "pool_ids")),
  },
];

export const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]));

export async function runTool(ctx: Ctx, name: string, args: unknown) {
  const tool = TOOL_MAP.get(name);
  if (!tool) throw new UserError(`Unknown tool "${name}".`, 404);
  const a = args && typeof args === "object" && !Array.isArray(args) ? (args as Args) : {};
  return tool.run(ctx, a);
}

export type { Zone };
