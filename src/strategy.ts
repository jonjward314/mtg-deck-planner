// Strategy layer: what the commander turns into value, what each card contributes to that,
// which cards feed each other, and what that means for brackets. The per-card role labels
// (vendor roles.ts) look at one card at a time; this looks at the whole deck around its
// commander. Everything here is derived from Oracle text and the combo data, and every
// claim carries the card names it rests on. It rates nothing: it reports signals.
import type { Card } from "../vendor/mtg-edh-mcp/src/types/index.js";
import type { MechanicAnnotation } from "../vendor/mtg-edh-mcp/src/types/index.js";
import { extractMechanics } from "../vendor/mtg-edh-mcp/src/analyze/mechanics.js";
import type { ComboHit } from "./combos.js";
import type { Entry } from "./analysis.js";

export interface Conversion {
  cost: number | "X" | null;
  gives: string[];
  text: string;
}
export interface Engine {
  card: string;
  resource: string;
  how: "tap" | "sacrifice";
  conversions: Conversion[];
}
export interface CardTag {
  name: string;
  tags: string[];
  notes: string[];
}
export interface Loop {
  cards: string[];
  confirmed_by_spellbook: boolean;
  caveats: string[];
}

const RESOURCES: [string, RegExp][] = [
  ["token", /\btokens?\b/i],
  ["creature", /\bcreatures?\b/i],
  ["artifact", /\bartifacts?\b/i],
  ["land", /\blands?\b/i],
];
const resourceOf = (q: string | null) => RESOURCES.find(([, re]) => re.test(q ?? ""))?.[0] ?? "permanent";

const GIVES: Record<string, string> = { add_mana: "mana", draw_cards: "cards", put_counters: "+1/+1 counters", create_token: "tokens", deal_damage: "damage", gain_life: "life" };

function byAbility(anns: readonly MechanicAnnotation[]): Map<number, MechanicAnnotation[]> {
  const m = new Map<number, MechanicAnnotation[]>();
  for (const a of anns) m.set(a.ability_index, [...(m.get(a.ability_index) ?? []), a]);
  return m;
}

/** Abilities that turn a pile of permanents into something else, e.g. "Tap two untapped tokens: add mana". */
export function commanderEngines(card: Card): Engine[] {
  const out = new Map<string, Engine>();
  for (const anns of byAbility(extractMechanics(card).annotations).values()) {
    const cost = anns.find((a) => a.category === "cost" && (a.kind === "tap_permanent" || a.kind === "sacrifice_permanent"));
    if (!cost) continue;
    const resource = resourceOf(cost.qualifier);
    const how = cost.kind === "tap_permanent" ? "tap" : "sacrifice";
    const key = `${resource}|${how}`;
    const engine = out.get(key) ?? { card: card.name, resource, how, conversions: [] };
    const gives = anns.filter((a) => a.category === "effect" && GIVES[a.kind]).map((a) => GIVES[a.kind]!);
    engine.conversions.push({ cost: cost.amount === "variable" ? null : (cost.amount as number | "X" | null), gives: [...new Set(gives)], text: cost.evidence.text });
    out.set(key, engine);
  }
  return [...out.values()];
}

// ---------------------------------------------------------------------------
// Per-card tags

const clean = (c: Card) => (c.oracle_text ?? "").replace(/\([^()]*\)/g, " ").replace(/\s+/g, " ");
const SCALES = /\bfor each\b|\bequal to\b|\bwhere x is\b|\bthat many\b|\btwice x\b/i;

interface Ability {
  card: Card;
  index: number;
  inputs: string[];
  outputs: string[];
  caveats: string[];
}

function creatureToken(q: string | null) {
  return /creature/i.test(q ?? "");
}

/** Tags and trigger-graph nodes for one card. */
function readCard(card: Card): { tag: CardTag; abilities: Ability[] } {
  const tags = new Set<string>();
  const notes: string[] = [];
  const text = clean(card);
  const abilities: Ability[] = [];
  const mech = extractMechanics(card);

  for (const [index, anns] of byAbility(mech.annotations)) {
    const trigger = anns.find((a) => a.category === "trigger");
    const effects = anns.filter((a) => a.category === "effect");
    const oneShot = anns[0]?.ability_kind === "spell" || (trigger?.kind === "enters_battlefield" && trigger.subject === "self");
    const repeatable = !oneShot && (anns[0]?.ability_kind === "triggered" || anns[0]?.ability_kind === "activated");

    for (const e of effects) {
      if (e.kind === "create_token" && (e.subject === "controller" || e.subject === "unknown")) {
        const utility = !creatureToken(e.qualifier);
        tags.add(utility ? "utility_token_maker" : "token_maker");
        if (repeatable) tags.add("repeatable_token_maker");
        if (SCALES.test(e.evidence.text)) {
          tags.add("scaling_token_maker");
          notes.push(`creates a number of tokens that scales (${e.evidence.text.slice(0, 80)})`);
        }
      }
    }

    // Trigger-graph node: what event wakes this ability and what events it causes.
    if (trigger && trigger.subject !== "opponent") {
      const inputs: string[] = [];
      const caveats: string[] = [];
      const evid = trigger.evidence.text;
      if (trigger.kind === "token_created" && trigger.subject === "controller") inputs.push("token_created");
      if (trigger.kind === "enters_battlefield" && trigger.subject !== "self" && (!trigger.qualifier || /creature/.test(trigger.qualifier)) && !/nontoken/.test(trigger.qualifier ?? "")) inputs.push("creature_etb");
      if (trigger.kind === "counters_placed") inputs.push(/put on (?:this|it\b)/i.test(evid) ? "counters@self" : "counters@any");
      if (/\b(green|white|blue|black|red|power|toughness|mana value|legendary|artifact creature)\b/i.test(evid)) caveats.push(`only some creatures qualify: "${evid}"`);
      if (trigger.condition.kind === "conditional" || effects.some((e) => e.condition.kind === "conditional")) caveats.push("has a condition");
      const outputs: string[] = [];
      for (const e of effects) {
        if (e.kind === "create_token" && e.subject !== "opponent") outputs.push("token_created", ...(creatureToken(e.qualifier) ? ["creature_etb"] : []));
        if (e.kind === "put_counters" && /\+1\/\+1/.test(e.qualifier ?? "")) outputs.push(e.subject === "self" ? "counters@self" : "counters@any");
      }
      if (inputs.length && outputs.length) abilities.push({ card, index, inputs, outputs: [...new Set(outputs)], caveats });

      // Payoffs: something good happens each time tokens or creatures arrive.
      if (inputs.includes("token_created") || inputs.includes("creature_etb")) {
        const kinds = new Set<string>();
        for (const e of effects) {
          if (e.kind === "deal_damage" && e.subject === "opponent") kinds.add("damage");
          else if (e.kind === "draw_cards") kinds.add("cards");
          else if (e.kind === "gain_life") kinds.add("life");
          else if (e.kind === "put_counters") kinds.add("counters");
          else if (e.kind === "add_mana" || (e.kind === "create_token" && /treasure/i.test(e.qualifier ?? ""))) kinds.add("mana");
          else if (e.kind === "create_token") kinds.add("tokens");
        }
        for (const k of kinds) tags.add(`arrival_payoff:${k}`);
        if (kinds.size) tags.add("arrival_payoff");
      }
    }
    if (trigger?.kind === "counters_placed" && effects.some((e) => e.kind === "create_token")) tags.add("counters_to_tokens");
  }

  // Replacement effects are not modeled by the extractor, so read them from the text.
  if (/tokens? would be created[^.]*(twice that many|an additional|plus an additional)/i.test(text)) {
    tags.add("token_multiplier");
    notes.push("replaces token creation with more tokens");
  }
  if (/if you would create a clue, food, or treasure token, instead create one of each/i.test(text)) {
    tags.add("token_multiplier");
    tags.add("utility_token_multiplier");
    notes.push("every Clue, Food or Treasure you make becomes one of each");
  }
  if (/for each (?:creature |other )?token you control[^.]*create a token that's a copy/i.test(text) || /for each creature token you control, create a token that's a copy/i.test(text)) {
    tags.add("token_doubler");
    notes.push("copies every token you control");
  }
  if (/tokens you control have "?\{t\}: add/i.test(text)) {
    tags.add("token_mana");
    notes.push("gives tokens mana abilities");
  }
  return { tag: { name: card.name, tags: [...tags], notes }, abilities };
}

// ---------------------------------------------------------------------------
// Loops: cards whose triggers feed each other (A's output wakes B, B's output wakes A).

function feeds(out: string, input: string) {
  if (out === input) return !out.endsWith("@self");
  return (out === "counters@any" && input === "counters@self") ;
}

function findLoops(abilities: Ability[], spellbook: ComboHit[]): Loop[] {
  const feeders = (a: Ability) => abilities.filter((b) => b.card.oracle_id !== a.card.oracle_id || b.index !== a.index).filter((b) => a.outputs.some((o) => b.inputs.some((i) => feeds(o, i))));
  const found = new Map<string, Loop>();
  const known = spellbook.map((c) => new Set(c.cards));
  const record = (chain: Ability[]) => {
    const names = [...new Set(chain.map((a) => a.card.name))].sort();
    if (names.length < 2) return;
    const key = names.join("|");
    if (found.has(key)) return;
    found.set(key, {
      cards: names,
      confirmed_by_spellbook: known.some((s) => s.size === names.length && names.every((n) => s.has(n))),
      caveats: [...new Set(chain.flatMap((a) => a.caveats.map((c) => `${a.card.name}: ${c}`)))],
    });
  };
  for (const a of abilities) {
    for (const b of feeders(a)) {
      if (feeders(b).some((x) => x === a)) record([a, b]);
      for (const c of feeders(b)) {
        if (c === a || c.card.oracle_id === a.card.oracle_id || c.card.oracle_id === b.card.oracle_id) continue;
        if (feeders(c).some((x) => x === a)) record([a, b, c]);
      }
    }
  }
  return [...found.values()].sort((x, y) => Number(y.confirmed_by_spellbook) - Number(x.confirmed_by_spellbook) || x.cards.length - y.cards.length).slice(0, 12);
}

// ---------------------------------------------------------------------------
// Brackets

const EXTRA_TURN = /\bextra turns?\b/i;
const LAND_DENIAL = /destroy all lands|each player sacrifices (?:a|all|\w+) lands?|players? can't untap lands|destroy target land|lands? you don't control (?:are|become)/i;
const SPELLBOOK_TAGS: Record<string, string> = { E: "Exhibition", C: "Core", P: "Precon-appropriate", O: "Oddball", S: "Spicy", R: "Ruthless" };

export interface Strategy {
  summary: string[];
  commander_engine: Engine[];
  engine_fit: "built around the commander's engine" | "supports the commander's engine" | "incidental" | "no engine found";
  token_economy: Record<string, string[]>;
  loops: Loop[];
  win_lines: string[];
  bracket: {
    game_changers: number;
    floor_from_game_changers: string;
    two_card_combos: { cards: string[]; produces: string[]; spellbook_tag: string | null; spellbook_says: string; combined_mana_value: number }[];
    tutors: string[];
    extra_turns: string[];
    mass_land_denial: string[];
    suggested_range: [number, number];
    reasoning: string[];
  };
  reclassified: { name: string; vendor_roles: string[]; strategy_tags: string[] }[];
  card_tags: CardTag[];
  caveats: string[];
}

export function assessStrategy(entries: readonly Entry[], cards: Map<string, Card>, combos: { complete: ComboHit[]; near_miss?: ComboHit[] }): Strategy {
  const inDeck = entries.filter((e) => e.zone !== "maybe");
  const deckCards = inDeck.map((e) => cards.get(e.oracle_id)).filter((c): c is Card => !!c);
  const commanders = inDeck.filter((e) => e.zone === "commander").map((e) => cards.get(e.oracle_id)).filter((c): c is Card => !!c);
  const engines = commanders.flatMap(commanderEngines);

  const read = deckCards.map(readCard);
  const withTag = (t: string) => read.filter((r) => r.tag.tags.includes(t)).map((r) => r.tag.name);
  const tokenResource = engines.some((e) => e.resource === "token");
  const economy: Record<string, string[]> = {
    token_makers: withTag("token_maker"),
    repeatable_token_makers: withTag("repeatable_token_maker"),
    scaling_token_makers: withTag("scaling_token_maker"),
    utility_token_makers: withTag("utility_token_maker"),
    token_multipliers: withTag("token_multiplier"),
    token_doublers: withTag("token_doubler"),
    token_mana: withTag("token_mana"),
    counters_to_tokens: withTag("counters_to_tokens"),
    arrival_payoffs: withTag("arrival_payoff"),
  };

  const loops = findLoops(read.flatMap((r) => r.abilities), combos.complete);
  const mv = (n: string) => deckCards.find((c) => c.name === n)?.mv ?? 0;
  const infinite = (c: ComboHit) => c.produces.some((p) => /infinite/i.test(p)) || c.is_win;
  const twoCard = combos.complete.filter((c) => c.cards.length <= 2 && infinite(c)).map((c) => ({
    cards: c.cards,
    produces: c.produces,
    spellbook_tag: c.bracket_tag,
    spellbook_says: c.bracket_tag ? (SPELLBOOK_TAGS[c.bracket_tag] ?? c.bracket_tag) : "untagged",
    combined_mana_value: c.cards.reduce((n, x) => n + mv(x), 0),
  }));

  // Win lines: an infinite token loop through a commander that spends tokens, or through a payoff that hurts opponents.
  const win: string[] = [];
  const tokenLoops = [...combos.complete.filter((c) => c.produces.some((p) => /infinite creature tokens|infinite creature etb/i.test(p))).map((c) => c.cards), ...loops.filter((l) => !l.confirmed_by_spellbook && l.caveats.length === 0).map((l) => l.cards)];
  const damagePayoffs = read.filter((r) => r.tag.tags.includes("arrival_payoff:damage")).map((r) => r.tag.name);
  const seen = new Set<string>();
  for (const cs of tokenLoops) {
    const k = cs.join("|");
    if (seen.has(k)) continue;
    seen.add(k);
    const parts: string[] = [];
    for (const e of engines.filter((x) => x.resource === "token")) for (const cv of e.conversions) if (cv.gives.length) parts.push(`${cv.cost ?? "some"} tokens → ${cv.gives.join(" and ")}`);
    if (parts.length) win.push(`${cs.join(" + ")} makes unlimited tokens; ${engines[0]!.card} turns them into ${parts.join("; ")}.`);
    if (damagePayoffs.length) win.push(`${cs.join(" + ")} makes unlimited creatures entering; ${damagePayoffs.join(", ")} deals damage to opponents each time.`);
  }

  const gcs = deckCards.filter((c) => c.game_changer === true).map((c) => c.name);
  const gcFloor = gcs.length === 0 ? "1 or 2 (no Game Changers; this says nothing about power)" : gcs.length <= 3 ? "3" : gcs.length <= 6 ? "4" : "5";
  const tutors = deckCards.filter((c) => c.roles.includes("tutor")).map((c) => c.name);
  const extraTurns = deckCards.filter((c) => EXTRA_TURN.test(clean(c))).map((c) => c.name);
  const landDenial = deckCards.filter((c) => LAND_DENIAL.test(clean(c))).map((c) => c.name);
  const reasoning: string[] = [];
  let lo = gcs.length > 6 ? 5 : gcs.length > 3 ? 4 : gcs.length > 0 ? 3 : 1;
  let hi = lo;
  if (twoCard.length) {
    lo = Math.max(lo, 4);
    hi = Math.max(hi, 5);
    reasoning.push(`${twoCard.length} two-card combo${twoCard.length > 1 ? "s" : ""} that make infinite effects or win. Brackets 1 to 3 allow no two-card combos, so this points to Bracket 4 or 5.`);
  }
  if (extraTurns.length > 1) {
    lo = Math.max(lo, 4);
    hi = Math.max(hi, 4);
    reasoning.push(`${extraTurns.length} extra-turn cards. Brackets 1 to 3 assume no intent to take more than one additional turn, and the panel's heuristic is no more than one extra-turn card.`);
  }
  if (landDenial.length) {
    lo = 5;
    hi = 5;
    reasoning.push(`${landDenial.length} mass land denial card${landDenial.length > 1 ? "s" : ""}. Only Bracket 5 allows mass land denial.`);
  }
  if (tutors.length >= 4) { hi = Math.max(hi, 4); reasoning.push(`${tutors.length} tutors make combos easier to find.`); }
  if (gcs.length) reasoning.push(`${gcs.length} Game Changer${gcs.length > 1 ? "s" : ""}.`);
  if (!reasoning.length) reasoning.push("No Game Changers, two-card combos or heavy tutoring found, so nothing here raises the bracket.");

  const buildAround = economy.token_makers!.length + economy.utility_token_makers!.length;
  const support = economy.token_multipliers!.length + economy.arrival_payoffs!.length + economy.token_doublers!.length + loops.length;
  const fit: Strategy["engine_fit"] = !tokenResource ? "no engine found" : buildAround >= 10 && support >= 5 ? "built around the commander's engine" : buildAround >= 5 ? "supports the commander's engine" : "incidental";

  const summary: string[] = [];
  for (const e of engines) summary.push(`${e.card} converts ${e.resource}s (by ${e.how === "tap" ? "tapping them" : "sacrificing them"}): ${e.conversions.map((c) => `${c.cost ?? "some"} → ${c.gives.join("/") || "an effect"}`).join("; ")}.`);
  if (tokenResource) summary.push(`${buildAround} cards make tokens (${economy.repeatable_token_makers!.length} repeatably), ${economy.token_multipliers!.length + economy.token_doublers!.length} multiply them, ${economy.arrival_payoffs!.length} pay off when creatures or tokens arrive.`);
  if (loops.length) summary.push(`${loops.filter((l) => l.confirmed_by_spellbook).length} confirmed and ${loops.filter((l) => !l.confirmed_by_spellbook).length} unconfirmed trigger loops between cards.`);

  const rolesOf = new Map(deckCards.map((c) => [c.name, [...c.roles]]));
  const reclassified = read
    .filter((r) => r.tag.tags.length && (rolesOf.get(r.tag.name) ?? []).every((x) => x === "utility" || x === "protection"))
    .map((r) => ({ name: r.tag.name, vendor_roles: rolesOf.get(r.tag.name) ?? [], strategy_tags: r.tag.tags }));

  return {
    summary,
    commander_engine: engines,
    engine_fit: fit,
    token_economy: economy,
    loops,
    win_lines: win,
    bracket: {
      game_changers: gcs.length,
      floor_from_game_changers: gcFloor,
      two_card_combos: twoCard,
      tutors,
      extra_turns: extraTurns,
      mass_land_denial: landDenial,
      suggested_range: [lo, hi],
      reasoning,
    },
    reclassified,
    card_tags: read.map((r) => r.tag).filter((t) => t.tags.length),
    caveats: [
      "Derived from Oracle text patterns and Commander Spellbook data. Loops marked unconfirmed need a human check: colors, targets and conditions are only partly read.",
      "A bracket range is a set of signals, not a rating. The official Commander Brackets page and your pod's agreement decide.",
      "Bracket 4 caps fast-mana Game Changers at three. The catalog has no fast-mana category, so that cap is not checked here.",
    ],
  };
}
