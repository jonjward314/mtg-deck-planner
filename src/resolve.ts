// Resolve imported lines (deck lists, pool CSVs) to card identities.
// Order: Scryfall printing id, then (set, collector number), then name. When a printing
// and the written name disagree, the name wins and the line gets a warning, so a typo in a
// set code can't silently swap a card.
import { resolveNames, resolvePrintings, resolveScryfallIds, suggestNames } from "./catalog.js";
import { nameKey } from "./util.js";

export interface LineToResolve {
  name: string;
  set?: string | null;
  number?: string | null;
  scryfall_id?: string | null;
}

export interface Resolution {
  oracle_id: string | null;
  via: "scryfall_id" | "printing" | "name" | null;
  warning?: string;
}

export async function resolveLines(db: D1Database, lines: readonly LineToResolve[]): Promise<Resolution[]> {
  const byId = await resolveScryfallIds(db, lines.map((l) => l.scryfall_id ?? "").filter(Boolean));
  const pairs = lines.filter((l) => l.set && l.number).map((l) => ({ set: l.set!, number: l.number! }));
  const byPrinting = pairs.length ? await resolvePrintings(db, pairs) : new Map<string, string>();
  const byName = await resolveNames(db, lines.map((l) => l.name));

  return lines.map((l) => {
    const named = byName.get(nameKey(l.name)) ?? null;
    const idHit = l.scryfall_id ? byId.get(l.scryfall_id) ?? null : null;
    const printHit = l.set && l.number ? byPrinting.get(`${l.set.toLowerCase()}:${l.number.toLowerCase()}`) ?? null : null;
    const exact = idHit ?? printHit;
    const via = idHit ? "scryfall_id" : "printing";
    if (exact && named && exact !== named) {
      return { oracle_id: named, via: "name", warning: `The ${via === "scryfall_id" ? "Scryfall id" : `printing (${l.set} ${l.number})`} points to a different card than "${l.name}"; used the name.` };
    }
    if (exact) return { oracle_id: exact, via };
    if (named) return { oracle_id: named, via: "name" };
    return { oracle_id: null, via: null };
  });
}

/** Suggestions for the unresolved names (bounded so a bad paste doesn't fan out). */
export async function suggestionsFor(db: D1Database, names: readonly string[], max = 25): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const n of [...new Set(names)].slice(0, max)) out[n] = await suggestNames(db, n);
  return out;
}
