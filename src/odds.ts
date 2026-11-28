// Exact hypergeometric draw odds for a Commander library. Deterministic math with
// stated assumptions; no simulation.
import type { Card } from "../vendor/mtg-edh-mcp/src/types/index.js";
import { COLORS, round } from "./util.js";

const lf: number[] = [0];
function logFactorial(n: number): number {
  for (let i = lf.length; i <= n; i++) lf[i] = lf[i - 1]! + Math.log(i);
  return lf[n]!;
}
function logChoose(n: number, k: number): number {
  if (k < 0 || k > n) return -Infinity;
  return logFactorial(n) - logFactorial(k) - logFactorial(n - k);
}
/** P(X = k): population N containing K successes, n draws without replacement. */
export function hyperPmf(N: number, K: number, n: number, k: number): number {
  if (k < 0 || k > n || k > K || n - k > N - K) return 0;
  return Math.exp(logChoose(K, k) + logChoose(N - K, n - k) - logChoose(N, n));
}
export function hyperAtLeast(N: number, K: number, n: number, k: number): number {
  let p = 0;
  for (let i = Math.max(0, k); i <= Math.min(n, K); i++) p += hyperPmf(N, K, n, i);
  return Math.min(1, p);
}
export function hyperBetween(N: number, K: number, n: number, lo: number, hi: number): number {
  let p = 0;
  for (let i = Math.max(0, lo); i <= Math.min(n, K, hi); i++) p += hyperPmf(N, K, n, i);
  return Math.min(1, p);
}
/** Cards seen by your turn t: 7-card opener plus one draw per turn (minus one on the play). */
export function cardsSeen(turn: number, onThePlay = false): number {
  return 7 + turn - (onThePlay ? 1 : 0);
}

export const isLand = (c: Pick<Card, "type_line">) => /\bLand\b/.test((c.type_line || "").split("//")[0] ?? "");

function producedColors(c: Card): Set<string> {
  const produced = (c.gameplay?.characteristics?.produced_mana as readonly string[] | null | undefined) ?? [];
  const out = new Set<string>(produced.filter((x) => (COLORS as readonly string[]).includes(x)));
  // "Add one mana of any color" sources without produced_mana (rare) still count.
  if (out.size === 0 && /add one mana of any color/i.test(c.oracle_text)) COLORS.forEach((x) => out.add(x));
  return out;
}
function producesMana(c: Card): boolean {
  const produced = (c.gameplay?.characteristics?.produced_mana as readonly string[] | null | undefined) ?? [];
  return produced.length > 0 || /\badd \{/i.test(c.oracle_text);
}
/** Cheap ramp: nonland permanents with mana value <= 2 that produce mana. */
export function isCheapRamp(c: Card): boolean {
  return !isLand(c) && c.mv <= 2 && producesMana(c) && !/\b(Instant|Sorcery)\b/.test(c.type_line);
}

function pips(cost: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of String(cost || "").matchAll(/\{([^}]+)\}/g)) {
    for (const c of COLORS) if ((m[1] ?? "").includes(c)) out[c] = (out[c] ?? 0) + 1;
  }
  return out;
}

export interface OddsInput {
  library: { card: Card; qty: number }[];
  commanders: Card[];
}

export function drawOdds({ library, commanders }: OddsInput) {
  const N = library.reduce((n, e) => n + e.qty, 0);
  const count = (pred: (c: Card) => boolean) => library.reduce((n, e) => n + (pred(e.card) ? e.qty : 0), 0);
  const lands = count(isLand);
  const ramp = count(isCheapRamp);
  const sources: Record<string, number> = {};
  for (const c of COLORS) sources[c] = count((card) => (isLand(card) || isCheapRamp(card)) && producedColors(card).has(c));

  const opening: Record<string, number> = {};
  for (let k = 0; k <= 7; k++) opening[String(k)] = round(hyperPmf(N, lands, 7, k), 4);

  const landDrops: Record<string, number> = {};
  for (const t of [2, 3, 4, 5, 6]) landDrops[`turn_${t}`] = round(hyperAtLeast(N, lands, cardsSeen(t), t));

  const commanderOnCurve = commanders.map((card) => {
    const mv = Math.max(1, Math.round(card.mv || 0));
    const seen = cardsSeen(mv);
    const pSources = hyperAtLeast(N, lands + ramp, seen, mv);
    let pColors = 1;
    for (const c of Object.keys(pips(card.mana_cost))) pColors *= hyperAtLeast(N, sources[c] ?? 0, seen, 1);
    return {
      commander: card.name,
      mana_value: mv,
      p_enough_sources_by_turn: round(pSources),
      p_each_color_by_turn: round(pColors),
      p_castable_on_curve_estimate: round(pSources * pColors),
    };
  });

  return {
    library_size: N,
    lands,
    cheap_ramp: ramp,
    color_sources: sources,
    opening_hand_lands: opening,
    p_opening_2_to_4_lands: round(hyperBetween(N, lands, 7, 2, 4)),
    p_land_drops_on_curve: landDrops,
    commander_on_curve: commanderOnCurve,
    assumptions: [
      "Exact hypergeometric draws from the library (commanders in the command zone), on the draw, no mulligans.",
      "Cheap ramp = nonland permanents with mana value 2 or less that produce mana; their casting cost and conditions are ignored.",
      "Tapped lands, conditional sources and fetch lands count as ordinary sources here; see the mana model for those details.",
      "Commander odds multiply the source check and each color check as if independent, so treat them as an estimate.",
    ],
    model: "hypergeometric-v1",
  };
}
