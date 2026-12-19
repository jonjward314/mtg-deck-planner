// Deck analysis: wraps the vendored mtg-edh-mcp rules and analysis modules and adds
// exact draw odds. All deterministic; every output says what it is based on.
import type { Card, Deck, CommandZoneKind, DeckCardEntry, Violation } from "../vendor/mtg-edh-mcp/src/types/index.js";
import { validateDeck } from "../vendor/mtg-edh-mcp/src/validate/index.js";
import { commanderColorIdentity } from "../vendor/mtg-edh-mcp/src/validate/commanderRules.js";
import { analyzeStats, analyzeCurve, analyzeComposition } from "../vendor/mtg-edh-mcp/src/analyze/stats.js";
import { analyzeManaBase, analyzeRoleCoverage } from "../vendor/mtg-edh-mcp/src/analyze/mana.js";
import { drawOdds } from "./odds.js";
import type { Zone } from "./util.js";

export interface Entry {
  oracle_id: string;
  zone: Zone;
  qty: number;
}

/**
 * Commander Brackets Game Changer limits, from the Commander Brackets beta update of 14 Dec 2026.
 * Kept as data. The Game Changer flag itself comes from Scryfall on catalog refresh.
 * Verify against the current official page.
 */
export const BRACKET_GAME_CHANGER_LIMITS = [
  { bracket: 1, name: "Exhibition", max: 0 },
  { bracket: 2, name: "Battlecruiser", max: 0 },
  { bracket: 3, name: "Clash", max: 3 },
  { bracket: 4, name: "High-Power", max: 6 },
  { bracket: 5, name: "Unlimited", max: Infinity },
] as const;

export function inferCommandZoneKind(commanders: readonly Card[]): CommandZoneKind {
  if (commanders.length < 2) return "single";
  const text = commanders.map((c) => `${c.type_line}\n${c.oracle_text}`).join("\n");
  if (/Choose a Background/i.test(text) || commanders.some((c) => /\bBackground\b/.test(c.type_line) && /Enchantment/.test(c.type_line))) return "background";
  if (/Time Lord Doctor/.test(text) || /Doctor's companion/i.test(text)) return "doctor_companion";
  return "partner";
}

export function toVendorDeck(id: string, name: string, entries: readonly Entry[], cards: Map<string, Card>, revision = 0, snapshot = ""): Deck {
  const commanderIds = entries.filter((e) => e.zone === "commander").map((e) => e.oracle_id);
  const commanderCards = commanderIds.map((i) => cards.get(i)).filter((c): c is Card => !!c);
  const library: DeckCardEntry[] = entries.filter((e) => e.zone === "main").map((e) => ({ oracle_id: e.oracle_id, qty: e.qty }));
  const lookup = (oid: string) => cards.get(oid) ?? null;
  return {
    deck_id: id,
    name,
    format: "commander",
    commanders: commanderIds,
    command_zone_kind: inferCommandZoneKind(commanderCards),
    cards: library,
    computed_color_identity: commanderColorIdentity({ commanders: commanderIds }, lookup),
    version: revision,
    data_snapshot: snapshot,
  };
}

export interface ValidationResult {
  ok: boolean;
  errors: Violation[];
  warnings: Violation[];
  total_cards: number;
  commanders: string[];
  color_identity: string;
  game_changers: string[];
  lowest_bracket_by_game_changers: number;
  notes: string[];
}

export function validate(entries: readonly Entry[], cards: Map<string, Card>): ValidationResult {
  const deck = toVendorDeck("check", "check", entries, cards);
  const violations = validateDeck(deck, (oid) => cards.get(oid) ?? null);
  const inDeck = entries.filter((e) => e.zone !== "maybe");
  const gameChangers = inDeck.map((e) => cards.get(e.oracle_id)).filter((c): c is Card => !!c && c.game_changer === true).map((c) => c.name);
  const bracket = BRACKET_GAME_CHANGER_LIMITS.find((b) => gameChangers.length <= b.max)!.bracket;
  const notes: string[] = [];
  if (deck.commanders.length === 0) notes.push("No commander is marked. Mark one with \"<- Commander\" or a Commander section.");
  return {
    ok: !violations.some((v) => v.severity === "error"),
    errors: violations.filter((v) => v.severity === "error"),
    warnings: violations.filter((v) => v.severity === "warning"),
    total_cards: inDeck.reduce((n, e) => n + e.qty, 0),
    commanders: deck.commanders.map((i) => cards.get(i)?.name ?? i),
    color_identity: deck.computed_color_identity.join(""),
    game_changers: gameChangers,
    lowest_bracket_by_game_changers: bracket,
    notes: [
      ...notes,
      "lowest_bracket_by_game_changers is only the minimum the Game Changer count allows. 0 Game Changers gives 1 whatever the deck does. For a combo-aware range use the strategy.bracket section.",
    ],
  };
}

export function analyze(entries: readonly Entry[], cards: Map<string, Card>) {
  const deck = toVendorDeck("check", "check", entries, cards);
  const lookup = (oid: string) => cards.get(oid) ?? null;
  const libraryEntries = deck.cards;
  const allEntries: DeckCardEntry[] = [...deck.commanders.map((oid) => ({ oracle_id: oid, qty: 1 })), ...libraryEntries];
  const library = libraryEntries.map((e) => ({ card: cards.get(e.oracle_id), qty: e.qty })).filter((x): x is { card: Card; qty: number } => !!x.card);
  const commanders = deck.commanders.map((oid) => cards.get(oid)).filter((c): c is Card => !!c);

  return {
    stats: analyzeStats(allEntries, lookup),
    curve_nonland: analyzeCurve(libraryEntries, lookup, { exclude_lands: true }),
    composition: analyzeComposition(libraryEntries, lookup),
    mana_base: analyzeManaBase(libraryEntries, lookup, { identity: deck.computed_color_identity }),
    role_coverage: analyzeRoleCoverage(libraryEntries, lookup),
    draw_odds: drawOdds({ library, commanders }),
    sources: {
      rules_and_mana_model: "mtg-edh-mcp (vendored, MIT) validate/ and analyze/ modules",
      roles: "Heuristic role labels from Oracle text patterns (mtg-edh-mcp roles.ts). Advisory, not legality.",
      odds: "Exact hypergeometric (src/odds.ts)",
    },
  };
}
