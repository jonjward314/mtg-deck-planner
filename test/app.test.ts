import { test } from "node:test";
import assert from "node:assert/strict";
import { buildTestDb, byName, TEST_DECK } from "./helpers.js";
import { runTool } from "../src/tools.js";
import { handleMcp } from "../src/mcp.js";
import { resolveLines } from "../src/resolve.js";
import { UserError } from "../src/util.js";

const env = buildTestDb();
const { ctx, db } = env;
const call = (name: string, args: Record<string, unknown> = {}) => runTool(ctx, name, args) as Promise<any>;

test("catalog builder: cards, skipped tokens, names, printings, combos, snapshot", async () => {
  const status = await call("catalog_status");
  assert.equal(status.ready, true);
  assert.equal(status.cards, 14, "token layout is skipped");
  const names = db.prepare("SELECT name_key, kind FROM card_names WHERE name_key IN ('fire test','fire test // ice test')").all() as { kind: string }[];
  assert.deepEqual(names.map((r) => r.kind).sort(), ["face", "name"]);
  const p = db.prepare("SELECT set_code, collector_number FROM printings LIMIT 1").get() as { set_code: string };
  assert.equal(p.set_code, "tst", "set codes are stored lowercased");
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM combos").get() as { n: number }).n, 2);
  assert.equal(status.snapshot.is_current, 1);
});

test("card search: Scryfall syntax, identity filter, legality default", async () => {
  const lands = await call("card_search", { query: "t:land" });
  assert.equal(lands.total, 3);
  const ub = await call("card_search", { query: "id<=ub", limit: 100 });
  const ubNames = ub.results.map((r: any) => r.name);
  assert.ok(ubNames.includes("Loop Engine"));
  assert.ok(!ubNames.includes("Burn Bolt"));
  assert.ok(!ubNames.includes("Banned Test Card"), "banned cards hidden by default");
  const all = await call("card_search", { query: "t:sorcery", include_illegal: true });
  assert.equal(all.total, 1);
  await assert.rejects(call("card_search", { query: "o:/draw/" }), UserError);
});

test("card_get by name, including a split card face", async () => {
  const c = await call("card_get", { card: "Ice Test" });
  assert.equal(c.name, "Fire Test // Ice Test");
  assert.equal(c.printings.length, 1);
  await assert.rejects(call("card_get", { card: "No Such Card" }), /No card/);
});

test("resolve: printing that disagrees with the name uses the name and warns", async () => {
  const [r] = await resolveLines(ctx.db, [{ name: "Burn Bolt", set: "TST", number: byName("Island").collector_number }]);
  assert.equal(r!.oracle_id, byName("Burn Bolt").oracle_id);
  assert.equal(r!.via, "name");
  assert.match(r!.warning!, /different card/);
});

let deckId = "";

test("deck import: preview, commit, idempotent retry, validation", async () => {
  const prev = await call("deck_import_preview", { text: TEST_DECK + "1 Mystery Card\n" });
  assert.equal(prev.deck_name, "Vexa");
  assert.equal(prev.unresolved.length, 1);
  assert.equal(prev.unresolved[0].name, "Mystery Card");
  const before = (db.prepare("SELECT COUNT(*) AS n FROM decks").get() as { n: number }).n;
  assert.equal(before, 0, "preview saves no deck");
  const c1 = await call("deck_import_commit", { preview_id: prev.preview_id, name: "Vexa Test" });
  deckId = c1.deck_id;
  assert.equal(c1.revision, 1);
  assert.equal(c1.total_cards, 100);
  assert.equal(c1.legal, true);
  const c2 = await call("deck_import_commit", { preview_id: prev.preview_id });
  assert.equal(c2.already_committed, true);
  assert.equal(c2.deck_id, deckId);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM decks").get() as { n: number }).n, 1);
});

test("import: unmarked commander is assumed from the first line, and can be changed", async () => {
  const unmarked = TEST_DECK.replace("Commander\n", "").replace("Deck\n", "");
  const p = await call("deck_import_preview", { text: unmarked });
  assert.deepEqual(p.validation.commanders, ["Vexa, Test Tyrant"]);
  assert.match(p.commander_note, /first card/);
  assert.ok(p.commander_candidates.includes("Vexa, Test Tyrant"));
  await assert.rejects(call("deck_import_preview", { text: unmarked, commander: "Gilded Test Crypt" }), /Not in this list/);
  const short = await call("deck_import_preview", { text: "1 Vexa, Test Tyrant\n1 Island\n" });
  assert.deepEqual(short.validation.commanders, []);
  assert.match(short.commander_note, /Pick one/);
  const chosen = await call("deck_import_preview", { text: "1 Vexa, Test Tyrant\n1 Island\n", commander: "Vexa, Test Tyrant" });
  assert.deepEqual(chosen.validation.commanders, ["Vexa, Test Tyrant"]);
});

test("import: an unmarked partner pair listed first becomes both commanders", async () => {
  const text = "1 Pip, Test Wanderer\n1 Tam, Test Gardener\n98 Island\n";
  const p = await call("deck_import_preview", { text });
  assert.deepEqual([...p.validation.commanders].sort(), ["Pip, Test Wanderer", "Tam, Test Gardener"]);
  assert.match(p.commander_note, /pair/);
  const chosen = await call("deck_import_preview", { text, commander: ["Tam, Test Gardener", "Pip, Test Wanderer"] });
  assert.equal(chosen.validation.commanders.length, 2);
});

test("deck_get: owned/missing, analysis with odds, combos near miss", async () => {
  const d = await call("deck_get", { deck_id: deckId });
  assert.equal(d.validation.ok, true);
  assert.equal(d.validation.color_identity, "UBR");
  const island = d.cards.find((c: any) => c.name === "Island");
  assert.equal(island.qty, 34, "duplicate lines merge");
  assert.equal(island.missing, 34, "nothing owned yet");
  assert.equal(d.analysis.draw_odds.library_size, 99);
  assert.equal(d.analysis.draw_odds.lands, 95);
  const pSum = Object.values(d.analysis.draw_odds.opening_hand_lands as Record<string, number>).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(pSum - 1) < 0.001);
  assert.equal(d.combos.complete.length, 0);
  assert.equal(d.combos.near_miss[0].missing[0], "Loop Partner");
  assert.deepEqual(d.combos.near_miss[0].requires, [{ template: "An artifact token maker", quantity: 1, zones: [] }]);
});

test("validation catches off-identity, banned and Game Changers", async () => {
  const r = await call("check_list", { text: "1 Vexa, Test Tyrant <- Commander\n1 Forest Sprite Elf\n1 Banned Test Card\n1 Gilded Test Crypt\n" });
  assert.equal(r.validation.ok, false);
  const text = JSON.stringify(r.validation.errors);
  assert.match(text, /Forest Sprite Elf/);
  assert.match(text, /Banned Test Card/);
  assert.deepEqual(r.validation.game_changers, ["Gilded Test Crypt"]);
  assert.equal(r.validation.lowest_bracket_by_game_changers, 3);
});

test("proposals: create with metrics, apply makes a revision, stale refused, retry safe", async () => {
  const p = await call("proposal_create", {
    deck_id: deckId,
    title: "Add the combo",
    items: [
      { action: "add", card: "Loop Partner", reason: "Completes the loop" },
      { action: "cut", card: "Island", reason: "Room" },
    ],
  });
  assert.equal(p.status, "pending");
  assert.equal(p.metrics_before.lands, 95);
  assert.equal(p.metrics_after.lands, 94);
  const deckBefore = await call("deck_get", { deck_id: deckId, include_analysis: false });
  assert.equal(deckBefore.revision, 1, "creating a proposal changes nothing");

  const other = await call("proposal_create", { deck_id: deckId, items: [{ action: "cut", card: "Swamp" }] });
  const a = await call("proposal_apply", { proposal_id: p.id });
  assert.equal(a.revision, 2);
  const again = await call("proposal_apply", { proposal_id: p.id });
  assert.equal(again.already_applied, true);
  await assert.rejects(call("proposal_apply", { proposal_id: other.id }), /changed since/);
  await assert.rejects(call("proposal_create", { deck_id: deckId, base_revision: 1, items: [{ action: "cut", card: "Swamp" }] }), /not current/);
  await assert.rejects(call("proposal_create", { deck_id: deckId, items: [{ action: "cut", card: "Gilded Test Crypt" }] }), /Can't cut/);

  const diff = await call("deck_diff", { deck_id: deckId, from: 1, to: 2 });
  assert.deepEqual(diff.added, [{ name: "Loop Partner", zone: "main", qty: 1 }]);
  assert.deepEqual(diff.removed, [{ name: "Island", zone: "main", qty: 1 }]);
  const d = await call("deck_get", { deck_id: deckId });
  assert.equal(d.combos.complete.length, 1);
  const audit = db.prepare("SELECT action FROM audit_events ORDER BY id").all() as { action: string }[];
  assert.ok(audit.some((r) => r.action === "proposal.apply"));
});

test("export round-trips through import", async () => {
  const e = await call("deck_export", { deck_id: deckId });
  assert.match(e.text, /Vexa, Test Tyrant/);
  const r = await call("check_list", { text: e.text });
  assert.equal(r.unresolved.length, 0);
  assert.equal(r.validation.total_cards, 100);
});

test("pools: ManaBox CSV import, owned counts, stats, search, fits commander", async () => {
  const pool = await call("pool_create", { name: "Collection" });
  const isl = byName("Island");
  const csv = [
    "Name,Set code,Set name,Collector number,Foil,Rarity,Quantity,ManaBox ID,Scryfall ID,Purchase price,Misprint,Altered,Condition,Language,Purchase price currency",
    `Island,TST,Test Set,${isl.collector_number},normal,common,40,1,${isl.id},0.1,false,false,near_mint,en,USD`,
    `Loop Partner,TST,Test Set,999,foil,common,1,2,,1.0,false,false,near_mint,en,USD`,
    `Gilded Test Crypt,TST,Test Set,,normal,rare,1,3,,,false,false,near_mint,en,USD`,
    `Not A Real Card,TST,Test Set,,normal,common,2,4,,,false,false,near_mint,en,USD`,
  ].join("\n");
  const imp = await call("pool_import", { pool_id: pool.pool_id, text: csv, mode: "replace" });
  assert.match(imp.format, /manabox/);
  assert.equal(imp.rows_imported, 3);
  assert.equal(imp.copies_imported, 42);
  assert.deepEqual(imp.unresolved.map((u: any) => u.name), ["Not A Real Card"]);

  const d = await call("deck_get", { deck_id: deckId, include_analysis: false });
  assert.equal(d.cards.find((c: any) => c.name === "Island").missing, 0);

  const stats = await call("pool_stats");
  assert.equal(stats.totals.copies, 42);
  assert.deepEqual(stats.game_changers, [{ name: "Gilded Test Crypt", qty: 1 }]);

  const s = await call("pool_search", { query: "t:artifact" });
  assert.deepEqual(s.results.map((r: any) => r.name), ["Gilded Test Crypt"]);

  const fit = await call("pool_fits_commander", { commander: "Vexa, Test Tyrant" });
  assert.equal(fit.color_identity, "UBR");
  assert.equal(fit.owned_cards_in_identity, 3);

  const wish = await call("pool_create", { name: "Wants", kind: "wishlist" });
  assert.equal(wish.counts_as_owned, false);
  await call("pool_import", { pool_id: wish.pool_id, text: "1 Burn Bolt" });
  const bolt = await call("card_get", { card: "Burn Bolt" });
  assert.equal(bolt.owned, 0, "wishlists don't count as owned");

  await assert.rejects(call("pool_delete", { pool_id: wish.pool_id }), /confirm/);
  await call("pool_delete", { pool_id: wish.pool_id, confirm: true });
});

test("pools: Mythic Tools text export, foreign-language names resolve by printing", async () => {
  const pool = await call("pool_create", { name: "Mythic export" });
  const isl = byName("Island");
  // Same shape as a Mythic Tools export: "qty Name (SET) number", duplicates allowed.
  const text = [`1 アイランド (TST) ${isl.collector_number}`, `2 Burn Bolt (TST) ${byName("Burn Bolt").collector_number}`, `1 Burn Bolt (TST) ${byName("Burn Bolt").collector_number}`].join("\n");
  const imp = await call("pool_import", { pool_id: pool.pool_id, text });
  assert.equal(imp.format, "text");
  assert.equal(imp.rows_imported, 3);
  assert.equal(imp.unresolved.length, 0);
  const stats = await call("pool_stats", { pool_ids: [pool.pool_id] });
  assert.equal(stats.totals.copies, 4);
  await call("pool_delete", { pool_id: pool.pool_id, confirm: true });
});

test("built decks count as owned", async () => {
  await call("deck_update", { deck_id: deckId, is_built: true });
  const bolt = await call("card_get", { card: "Burn Bolt" });
  assert.equal(bolt.owned, 1);
  const owned = await call("card_search", { query: "t:instant", owned_only: true });
  assert.ok(owned.results.some((r: any) => r.name === "Burn Bolt"));
});

test("MCP: initialize, tools/list, tools/call, errors as tool results", async () => {
  const post = (body: unknown) => handleMcp(new Request("https://x/mcp", { method: "POST", body: JSON.stringify(body) }), { ...ctx, client: "mcp" });
  const init = await (await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })).json() as any;
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.match(init.result.instructions, /proposal/);
  const list = await (await post({ jsonrpc: "2.0", id: 2, method: "tools/list" })).json() as any;
  assert.ok(list.result.tools.length >= 25);
  const ok = await (await post({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "card_get", arguments: { card: "Island" } } })).json() as any;
  assert.equal(ok.result.structuredContent.name, "Island");
  const bad = await (await post({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "card_get", arguments: { card: "Nope" } } })).json() as any;
  assert.equal(bad.result.isError, true);
  const note = await post({ jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(note.status, 202);
});

test("rules: parsed from the real file layout, searchable, with glossary and rulings", async () => {
  const status = await call("catalog_status");
  assert.equal(status.rules_effective, "November 14, 2026");
  assert.ok(status.rules >= 15, `rules counted (${status.rules})`);
  assert.equal(status.rulings, 2, "rulings for unknown cards are dropped");

  // Body, not the table of contents: section 903 has its title and children.
  const sec = await call("rule_get", { rule: "903" });
  assert.equal(sec.rule.title, "Commander");
  assert.deepEqual(sec.children.map((c: any) => c.id), ["903.3", "903.9"], "903.10a has parent 903.10, which this cut-down file lacks");

  const partner = await call("rule_get", { rule: "702.124" });
  assert.equal(partner.rule.text, "Partner");
  assert.deepEqual(partner.children.map((c: any) => c.id), ["702.124a", "702.124b"]);
  assert.match(partner.children[1].text, /Example: Pip and Tam/, "example lines stay with their rule");
  assert.ok(partner.see_also.includes("903"));

  const term = await call("rule_get", { rule: "partner" });
  assert.equal(term.rule.kind, "glossary");
  await assert.rejects(call("rule_get", { rule: "Bogus term" }), UserError);

  const dmg = await call("rules_search", { query: "How much commander damage loses the game?" });
  assert.equal(dmg.results[0].id, "903.10a", "best match first");
  const dies = await call("rules_search", { query: "my commander would go to the graveyard" });
  assert.ok(dies.results.some((r: any) => r.id === "903.9"));
  const kw = await call("rules_search", { query: "Partner" });
  assert.equal(kw.results[0].kind, "glossary", "exact glossary term first");
  assert.ok(kw.results.some((r: any) => r.id === "702.124a"), "subrules are titled by their keyword");
  const byNum = await call("rules_search", { query: "903.9" });
  assert.equal(byNum.rule.id, "903.9");
  // FTS syntax in user input is neutralized.
  const weird = await call("rules_search", { query: 'partner" OR NEAR(' });
  assert.ok(weird.results.length > 0);

  const card = await call("card_get", { card: "Vexa, Test Tyrant" });
  assert.deepEqual(card.rulings.map((r: any) => r.date), ["2026-01-02", "2026-02-03"]);
});

test("knowledge: notes are searchable, corrected by superseding, and shown with the deck", async () => {
  const { ctx, db } = buildTestDb();
  const prev = (await runTool(ctx, "deck_import_preview", { text: TEST_DECK })) as any;
  const { deck_id } = (await runTool(ctx, "deck_import_commit", { preview_id: prev.preview_id })) as any;

  const added = (await runTool(ctx, "deck_note_add", { deck_id, kind: "rejected", title: "Loop Engine is too slow", body: "100% of games stall_here", cards: ["Loop Engine"], tags: ["Combo", "combo"] })) as any;
  assert.deepEqual(added.note.cards, ["Loop Engine"]);
  assert.deepEqual(added.note.tags, ["combo"]);
  assert.equal(added.note.revision, 1);
  await assert.rejects(() => runTool(ctx, "deck_note_add", { deck_id, kind: "rumor", title: "x" }), UserError);
  await assert.rejects(() => runTool(ctx, "deck_note_add", { deck_id, kind: "decision", title: "x", cards: ["No Such Card"] }), UserError);
  await assert.rejects(() => runTool(ctx, "deck_note_add", { deck_id: "nope", kind: "decision", title: "x" }), UserError);

  const find = async (args: Record<string, unknown>) => ((await runTool(ctx, "deck_note_search", args)) as any).total;
  assert.equal(await find({ deck_id, card: "Loop Engine", kind: "rejected", tag: "COMBO", query: "slow stall_here" }), 1);
  assert.equal(await find({ query: "100%" }), 1);
  assert.equal(await find({ query: "stall%here" }), 0); // wildcards are literal
  assert.equal(await find({ card: "Burn Bolt" }), 0);

  await assert.rejects(() => runTool(ctx, "deck_note_update", { note_id: added.note.id, title: "No reason given" }), UserError);
  const fixed = (await runTool(ctx, "deck_note_update", { note_id: added.note.id, reason: "Tested again", kind: "decision", body: "" })) as any;
  assert.equal(fixed.note.title, "Loop Engine is too slow");
  assert.equal(fixed.note.body, "");
  assert.deepEqual(fixed.note.cards, ["Loop Engine"]);
  assert.equal(fixed.note.supersedes, added.note.id);
  await assert.rejects(() => runTool(ctx, "deck_note_update", { note_id: added.note.id, reason: "again", title: "y" }), UserError);
  assert.equal(await find({ deck_id }), 1);
  assert.equal(await find({ deck_id, include_inactive: true }), 2);

  const deck = (await runTool(ctx, "deck_get", { deck_id, include_analysis: false })) as any;
  assert.deepEqual(deck.knowledge.notes.map((n: any) => n.id), [fixed.note.id]);

  await runTool(ctx, "deck_note_update", { note_id: fixed.note.id, reason: "No longer relevant", retract: true });
  assert.equal(await find({ deck_id }), 0);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action LIKE 'note.%'").get() as any).n, 3);
});

test("knowledge: saved analyses keep computed metrics per revision", async () => {
  const { ctx } = buildTestDb();
  const commit = async (extra: Record<string, unknown> = {}) => {
    const p = (await runTool(ctx, "deck_import_preview", { text: TEST_DECK, ...extra })) as any;
    return ((await runTool(ctx, "deck_import_commit", { preview_id: p.preview_id })) as any).deck_id as string;
  };
  const deck_id = await commit();
  await assert.rejects(() => runTool(ctx, "deck_analysis_save", { deck_id, title: "Empty" }), UserError);
  const first = (await runTool(ctx, "deck_analysis_save", { deck_id, title: "Baseline", kind: "Mana", summary: "Fine", findings: { weaknesses: ["slow"] } })) as any;
  assert.equal(first.revision, 1);
  assert.equal(typeof first.metrics.lands, "number");
  await commit({ deck_id });
  await runTool(ctx, "deck_analysis_save", { deck_id, title: "After re-import", summary: "Same" });
  const h = (await runTool(ctx, "deck_analysis_history", { deck_id })) as any;
  assert.deepEqual(h.analyses.map((a: any) => [a.revision, a.outdated]), [[2, false], [1, true]]);
  assert.deepEqual(h.analyses[1].findings, { weaknesses: ["slow"] });
  assert.equal(((await runTool(ctx, "deck_analysis_history", { deck_id, kind: "mana" })) as any).analyses.length, 1);
});

test("each deck card gets a picture, preferring the printing the list named", async () => {
  const { ctx, db } = buildTestDb();
  const preview = (await runTool(ctx, "deck_import_preview", { text: TEST_DECK, name: "Pictures" })) as { preview_id: string };
  const { deck_id } = (await runTool(ctx, "deck_import_commit", { preview_id: preview.preview_id })) as { deck_id: string };
  const vexa = byName("Vexa, Test Tyrant");
  // A newer printing of the commander: used only when the list names no printing.
  db.prepare(`INSERT INTO printings (oracle_id, scryfall_id, set_code, set_name, collector_number, rarity, prices, released_at) VALUES (?, 'newer', 'new', 'Newer Set', '7', 'rare', '{"usd":"1.00"}', '2025-01-01')`).run(vexa.oracle_id);
  const images = async () => ((await runTool(ctx, "deck_get", { deck_id })) as { cards: { name: string; image_id: string | null }[] }).cards;
  const named = await images();
  assert.ok(named.every((c) => c.image_id));
  assert.equal(named.find((c) => c.name === vexa.name)!.image_id, vexa.id);
  db.exec(`UPDATE deck_entries SET set_code = NULL, collector_number = NULL`);
  assert.equal((await images()).find((c) => c.name === vexa.name)!.image_id, "newer");
});

test("card search can sort by price both ways and returns pictures", async () => {
  const { ctx } = buildTestDb();
  const search = async (args: Record<string, unknown>) => ((await runTool(ctx, "card_search", args)) as { total: number; results: { name: string; price_usd: number | null; image_id: string | null }[] }).results;
  const dear = await search({ query: "t:artifact", order: "price", descending: true });
  assert.equal(dear[0]!.name, "Gilded Test Crypt");
  const cheap = await search({ query: "t:artifact", order: "price" });
  assert.equal(cheap.at(-1)!.name, "Gilded Test Crypt");
  assert.ok(dear.every((c) => c.image_id));
  // Browsing your own cards: your printing's picture, most copies first, one pool at a time.
  const { pool_id } = (await runTool(ctx, "pool_create", { name: "Box" })) as { pool_id: string };
  await runTool(ctx, "pool_import", { pool_id, text: "3 Testing Ring\n1 Burn Bolt" });
  const mine = async (args: Record<string, unknown>) => ((await runTool(ctx, "pool_search", { query: "", ...args })) as { results: { name: string; owned: number; in_pools?: number; image_id: string | null }[] }).results;
  assert.deepEqual((await mine({ order: "owned", descending: true })).map((c) => [c.name, c.owned]), [["Testing Ring", 3], ["Burn Bolt", 1]]);
  assert.deepEqual((await mine({ pool_ids: [pool_id], order: "owned" })).map((c) => [c.name, c.in_pools]), [["Burn Bolt", 1], ["Testing Ring", 3]]);
  assert.deepEqual((await mine({ name: "bolt" })).map((c) => c.name), ["Burn Bolt"]);
  assert.ok((await mine({})).every((c) => c.image_id));
  // Typing part of a name finds it.
  assert.deepEqual((await search({ query: "", name: "gild cry" })).map((c) => c.name), ["Gilded Test Crypt"]);
  assert.deepEqual(await search({ query: "", name: "100%_" }), []);
  // The shapes the search screen builds.
  assert.deepEqual((await search({ query: '(loop) o:"untap target" id<=u (t:artifact or t:creature) (mv=3 or mv>=7)' })).map((c) => c.name), ["Loop Engine"]);
  assert.deepEqual((await search({ query: "id<=c (t:artifact or t:creature) usd<=5" })).map((c) => c.name), ["Testing Ring"]);
});
