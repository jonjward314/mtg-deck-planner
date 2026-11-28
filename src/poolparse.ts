// Parse card-pool uploads: CSV exports from ManaBox, Moxfield, Archidekt, Deckbox,
// Dragon Shield and similar (detected by header names), or plain text lists.
import { parseDecklist } from "./decklist.js";

export interface PoolRow {
  lineNo: number;
  qty: number;
  name: string;
  set: string | null;
  number: string | null;
  scryfall_id: string | null;
  finish: string;
  condition: string | null;
  language: string | null;
  purchase_price: number | null;
}

export interface PoolParseResult {
  format: string;
  rows: PoolRow[];
  skipped: { lineNo: number; line: string; reason: string }[];
}

/** Minimal RFC 4180 CSV parser (quotes, escaped quotes, commas/newlines in quotes). */
export function parseCsv(text: string, delimiter = ","): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === delimiter) {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += ch;
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

const norm = (h: string) => h.toLowerCase().replace(/[^a-z]/g, "");
const COLUMN_ALIASES: Record<string, string[]> = {
  qty: ["quantity", "count", "qty", "amount", "number of cards", "copies"].map(norm),
  name: ["name", "card name", "cardname", "card"].map(norm),
  set: ["set code", "setcode", "edition code", "editioncode", "set", "edition", "expansion code"].map(norm),
  number: ["collector number", "collectornumber", "card number", "cardnumber", "number", "cn"].map(norm),
  scryfall_id: ["scryfall id", "scryfallid", "scryfall uuid"].map(norm),
  foil: ["foil", "finish", "printing", "foil/nonfoil"].map(norm),
  condition: ["condition"].map(norm),
  language: ["language", "lang"].map(norm),
  price: ["purchase price", "purchaseprice", "price bought", "pricebought", "acquired price"].map(norm),
};

function detectFormat(headers: string[]): string {
  const h = headers.map(norm).join(",");
  if (h.includes("manaboxid")) return "manabox-csv";
  if (h.includes("tradelistcount")) return h.includes("cardnumber") ? "deckbox-csv" : "moxfield-csv";
  if (h.includes("editionname") && h.includes("editioncode")) return "archidekt-csv";
  return "csv";
}

function looksLikeCsv(text: string): boolean {
  const first = text.split(/\r?\n/, 1)[0] ?? "";
  const cells = parseCsv(first)[0] ?? [];
  if (cells.length < 2) return false;
  const headers = cells.map(norm);
  return headers.some((c) => COLUMN_ALIASES.name!.includes(c));
}

export function parseCardPool(text: string): PoolParseResult {
  const src = String(text ?? "").replace(/^﻿/, "");
  if (!looksLikeCsv(src)) {
    const { entries, report } = parseDecklist(src);
    return {
      format: "text",
      rows: entries.map((e) => ({
        lineNo: e.lineNo,
        qty: e.quantity,
        name: e.name,
        set: e.set,
        number: e.number,
        scryfall_id: null,
        finish: e.foil ? "foil" : "nonfoil",
        condition: null,
        language: null,
        purchase_price: null,
      })),
      skipped: report.filter((r) => r.kind === "unparsed").map((r) => ({ lineNo: r.lineNo, line: r.line, reason: r.reason ?? "could not read this line" })),
    };
  }

  const table = parseCsv(src);
  const headers = table[0] ?? [];
  const idx: Record<string, number> = {};
  headers.forEach((h, i) => {
    const n = norm(h);
    for (const [key, aliases] of Object.entries(COLUMN_ALIASES)) {
      if (idx[key] === undefined && aliases.includes(n)) idx[key] = i;
    }
  });
  // "Edition" in Moxfield/Deckbox is a set code or set name; prefer an explicit code column.
  const format = detectFormat(headers);
  const rows: PoolRow[] = [];
  const skipped: PoolParseResult["skipped"] = [];
  const cell = (r: string[], key: string) => (idx[key] !== undefined ? (r[idx[key]!] ?? "").trim() : "");

  table.slice(1).forEach((r, i) => {
    const lineNo = i + 2;
    const name = cell(r, "name");
    if (!name) {
      skipped.push({ lineNo, line: r.join(","), reason: "no card name" });
      return;
    }
    const qtyRaw = cell(r, "qty");
    const qty = qtyRaw === "" ? 1 : parseInt(qtyRaw, 10);
    if (!(qty > 0)) {
      skipped.push({ lineNo, line: r.join(","), reason: `quantity "${qtyRaw}" is not a positive number` });
      return;
    }
    const foilRaw = cell(r, "foil").toLowerCase();
    const finish = foilRaw.includes("etched") ? "etched" : foilRaw === "" || ["normal", "nonfoil", "no", "false", "0", "regular"].includes(foilRaw) ? "nonfoil" : "foil";
    const priceRaw = cell(r, "price").replace(/[^0-9.]/g, "");
    const set = cell(r, "set");
    rows.push({
      lineNo,
      qty,
      name,
      set: set && set.length <= 6 ? set.toUpperCase() : null,
      number: cell(r, "number") || null,
      scryfall_id: cell(r, "scryfall_id") || null,
      finish,
      condition: cell(r, "condition") || null,
      language: cell(r, "language") || null,
      purchase_price: priceRaw ? Number(priceRaw) : null,
    });
  });
  return { format, rows, skipped };
}
