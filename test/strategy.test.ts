// Regression test for the commander-aware evaluator. The cards are made up but copy the
// shapes that exposed the gap: a commander that spends tokens, token loops through counters,
// token multipliers, and a deck with no Game Changers that is still not a low bracket.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Card } from "../vendor/mtg-edh-mcp/src/types/index.js";
import { assessStrategy } from "../src/strategy.js";
import type { Entry } from "../src/analysis.js";

let n = 0;
const card = (name: string, type_line: string, oracle_text: string, mv = 2, roles: string[] = []) =>
  ({ oracle_id: `id-${++n}`, name, type_line, oracle_text, mv, keywords: [], roles, mana_cost: "", game_changer: false }) as unknown as Card;

const cards = [
  card("Tapper Test", "Legendary Creature — Rabbit", "Tap two untapped tokens you control: Add one mana of any color.\nTap three untapped tokens you control: Draw a card.\nTap four untapped tokens you control: Put three +1/+1 counters on Tapper Test.", 3),
  card("Counter Tracker", "Legendary Creature — Peasant", "Whenever you create a token, put a +1/+1 counter on target creature you control other than Counter Tracker.", 3),
  card("Oak Test", "Creature — Treefolk", "Whenever one or more +1/+1 counters are put on this creature, you may create a 1/1 green Squirrel creature token.", 3),
  card("Green Denizen", "Creature — Elf", "Whenever another green creature you control enters, put a +1/+1 counter on target creature.", 4),
  card("Doubler Test", "Legendary Creature — Horror", "If one or more tokens would be created under your control, twice that many of those tokens are created instead.\n{1}, Sacrifice two other artifacts: Put an indestructible counter on Doubler Test.", 4, ["protection"]),
  card("Manufactor Test", "Artifact Creature — Worker", "If you would create a Clue, Food, or Treasure token, instead create one of each.", 3),
  card("Maker Test", "Creature — Elf", "When this creature enters, create two 1/1 white Soldier creature tokens.", 3),
  card("Copycat Spell", "Instant", "For each token you control, create a token that's a copy of that permanent.", 4),
  card("Pinger Test", "Enchantment", "Whenever another creature you control enters, Pinger Test deals 2 damage to each opponent.", 4),
];
const entries: Entry[] = cards.map((c, i) => ({ oracle_id: c.oracle_id, zone: i === 0 ? "commander" : "main", qty: 1 }));
const map = new Map(cards.map((c) => [c.oracle_id, c]));
const combo = (names: string[], tag: string | null) => ({ id: names.join("+"), cards: names, missing: [], requires: [], produces: ["Infinite creature tokens"], identity: "G", is_win: false, bracket_tag: tag, popularity: 1 });

test("the commander's engine is read from its text", () => {
  const s = assessStrategy(entries, map, { complete: [] });
  const e = s.commander_engine[0]!;
  assert.equal(e.resource, "token");
  assert.equal(e.how, "tap");
  assert.deepEqual(e.conversions.map((c) => [c.cost, c.gives]), [[2, ["mana"]], [3, ["cards"]], [4, ["+1/+1 counters"]]]);
});

test("token multipliers, doublers and payoffs are tagged even without a role", () => {
  const s = assessStrategy(entries, map, { complete: [] });
  assert.deepEqual(s.token_economy.token_multipliers!.sort(), ["Doubler Test", "Manufactor Test"]);
  assert.deepEqual(s.token_economy.token_doublers, ["Copycat Spell"]);
  assert.deepEqual(s.token_economy.arrival_payoffs!.sort(), ["Counter Tracker", "Green Denizen", "Pinger Test"]);
  assert.ok(s.card_tags.find((t) => t.name === "Pinger Test")!.tags.includes("arrival_payoff:damage"));
  assert.ok(s.token_economy.token_makers!.includes("Maker Test"));
  // The vendor labelled Doubler Test as protection only; the strategy layer says what it does.
  assert.ok(s.reclassified.some((r) => r.name === "Doubler Test" && r.strategy_tags.includes("token_multiplier")));
});

test("trigger loops are found, and ones with restrictions say so", () => {
  const s = assessStrategy(entries, map, { complete: [combo(["Counter Tracker", "Oak Test"], "R")] });
  const tracker = s.loops.find((l) => l.cards.join() === "Counter Tracker,Oak Test");
  assert.ok(tracker?.confirmed_by_spellbook);
  const denizen = s.loops.find((l) => l.cards.join() === "Green Denizen,Oak Test");
  assert.ok(denizen && !denizen.confirmed_by_spellbook && denizen.caveats.some((c) => c.includes("green")));
  assert.ok(s.win_lines.some((w) => w.includes("Tapper Test") && w.includes("mana")));
});

test("no Game Changers does not mean a low bracket when two-card combos exist", () => {
  const none = assessStrategy(entries, map, { complete: [] });
  assert.equal(none.bracket.suggested_range[0], 1);
  const some = assessStrategy(entries, map, { complete: [combo(["Counter Tracker", "Oak Test"], "R")] });
  assert.deepEqual(some.bracket.suggested_range, [4, 5]);
  assert.ok(some.bracket.reasoning.some((r) => r.includes("Brackets 1 to 3 allow no two-card combos")));
});

test("December 2026 rules: Game Changer caps, extra turns and mass land denial", () => {
  const gc = (name: string) => Object.assign(card(name, "Artifact", "{T}: Add {C}.", 1), { game_changer: true });
  const plain = (name: string, text: string) => card(name, "Sorcery", text, 3);
  const range = (cs: Card[]) => assessStrategy(cs.map((c) => ({ oracle_id: c.oracle_id, zone: "main", qty: 1 }) as Entry), new Map(cs.map((c) => [c.oracle_id, c])), { complete: [] }).bracket.suggested_range;

  assert.deepEqual(range(["a", "b", "c", "d"].map(gc)), [4, 4]);
  assert.deepEqual(range(["a", "b", "c"].map(gc)), [3, 3]);
  assert.deepEqual(range(Array.from({ length: 7 }, (_, i) => gc(`GC ${i}`))), [5, 5]);
  assert.deepEqual(range([plain("One Turn", "Take an extra turn after this one.")]), [1, 1]);
  assert.deepEqual(range([plain("Turn A", "Take an extra turn after this one."), plain("Turn B", "Take an extra turn after this one.")]), [4, 4]);
  assert.deepEqual(range([plain("Lands Out", "Destroy all lands.")]), [5, 5]);
});
