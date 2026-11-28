// Small shared helpers.

export const COLORS = ["W", "U", "B", "R", "G"] as const;

/**
 * Normalize a card name for lookup: case, accents, curly quotes, dashes, spacing,
 * and split-card separators. "Lim-Dûl's Vault" -> "lim-dul's vault".
 */
export function nameKey(name: string | null | undefined): string {
  return String(name ?? "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[‘’ʼ`´]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, "-")
    .replace(/\s*\/\/?\s*/g, " // ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/** Sort color letters into WUBRG order: ["G","U"] or "GU" -> "UG". */
export function colorString(colors: readonly string[] | string | null | undefined): string {
  const raw = Array.isArray(colors) ? colors.join("") : String(colors ?? "");
  const set = new Set(raw.toUpperCase().split(""));
  return COLORS.filter((c) => set.has(c)).join("");
}

export function newId(prefix: string): string {
  const bytes = new Uint8Array(9);
  crypto.getRandomValues(bytes);
  const b64 = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `${prefix}_${b64}`;
}

export function json(data: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra },
  });
}

/** An error whose message is safe to show the user (bad input, not found, conflict). */
export class UserError extends Error {
  constructor(
    message: string,
    public status = 400,
    public detail?: unknown,
  ) {
    super(message);
  }
}

export function chunk<T>(arr: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

export function round(x: number, digits = 3): number {
  const f = 10 ** digits;
  return Math.round(x * f) / f;
}

export type Zone = "commander" | "main" | "maybe";
export const ZONES: readonly Zone[] = ["commander", "main", "maybe"];
