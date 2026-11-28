// Parse plain-text decklists and card lists (Moxfield / Archidekt / MTGA / ManaBox text).
//
// Accepted line shapes:
//   1 Kefka, Court Mage (FIN) 231 <- Commander
//   1x Sol Ring
//   Sol Ring
//   2 Island (BRO) 281 *F*
//   1 Valley Floodcaller (PBLB) 79p
// Section headers switch the zone: "Commander", "Deck", "Mainboard", "Sideboard",
// "Maybeboard", "Considering" (optionally with ":" , "//" or a "(12)" count).
// Commander markers on a line: "<- Commander", "*CMDR*", "[Commander]".
// Every non-blank line is reported back as card, header, comment or unparsed,
// so an import never silently drops a line.
import type { Zone } from "./util.js";

export interface ParsedLine {
  lineNo: number;
  line: string;
  quantity: number;
  name: string;
  set: string | null;
  number: string | null;
  foil: boolean;
  zone: Zone;
}

export interface LineReport {
  lineNo: number;
  line: string;
  kind: "card" | "header" | "comment" | "unparsed";
  zone?: Zone;
  reason?: string;
}

const HEADER =
  /^(?:\/\/\s*)?(commanders?|command zone|deck|main ?board|main|sideboard|side|maybe ?board|maybe|considering|companion|tokens)\s*:?\s*(?:\(\d+\))?$/i;
const COMMANDER_MARK = /\s*(?:<-+\s*commander|\*cmdr\*|\[commander\]|#\s*commander)\s*$/i;
const LINE =
  /^(?:(\d+)\s*[xX]?\s+)?(.+?)(?:\s+\(([A-Za-z0-9]{2,6})\)(?:\s+([A-Za-z0-9\-★*]+))?)?((?:\s+\*[A-Za-z]+\*)*)\s*$/;

function zoneForHeader(word: string): Zone | "skip" {
  const w = word.toLowerCase().replace(/\s+/g, "");
  if (w.startsWith("command")) return "commander";
  if (w === "tokens") return "skip";
  if (w.startsWith("maybe") || w === "considering" || w.startsWith("side") || w === "companion") return "maybe";
  return "main";
}

export function parseDecklist(text: string): { entries: ParsedLine[]; report: LineReport[] } {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  const entries: ParsedLine[] = [];
  const report: LineReport[] = [];
  let zone: Zone | "skip" = "main";

  lines.forEach((raw, i) => {
    const lineNo = i + 1;
    const line = raw.trim();
    if (!line) return;
    const h = line.match(HEADER);
    if (h && h[1]) {
      zone = zoneForHeader(h[1]);
      report.push({ lineNo, line, kind: "header", zone: zone === "skip" ? undefined : zone });
      return;
    }
    if (line.startsWith("#") || line.startsWith("//")) {
      report.push({ lineNo, line, kind: "comment" });
      return;
    }
    if (zone === "skip") {
      report.push({ lineNo, line, kind: "comment", reason: "token section" });
      return;
    }
    let body = line;
    let lineZone: Zone = zone;
    if (COMMANDER_MARK.test(body)) {
      body = body.replace(COMMANDER_MARK, "");
      lineZone = "commander";
    }
    const m = body.match(LINE);
    if (!m || !m[2]) {
      report.push({ lineNo, line, kind: "unparsed" });
      return;
    }
    const quantity = m[1] ? parseInt(m[1], 10) : 1;
    if (!(quantity > 0) || quantity > 999) {
      report.push({ lineNo, line, kind: "unparsed", reason: "bad quantity" });
      return;
    }
    entries.push({
      lineNo,
      line,
      quantity,
      name: m[2].trim(),
      set: m[3] ? m[3].toUpperCase() : null,
      number: m[4] ?? null,
      foil: /\*f\*|\*etched\*/i.test(m[5] ?? ""),
      zone: lineZone,
    });
    report.push({ lineNo, line, kind: "card" });
  });

  return { entries, report };
}

export interface ExportEntry {
  name: string;
  qty: number;
  zone: Zone;
  set_code?: string | null;
  collector_number?: string | null;
}

/** Turn a deck back into text that Moxfield, Archidekt and this importer accept. */
export function formatDecklist(entries: readonly ExportEntry[], withPrintings = true): string {
  const line = (e: ExportEntry) =>
    `${e.qty} ${e.name}${withPrintings && e.set_code ? ` (${e.set_code})${e.collector_number ? " " + e.collector_number : ""}` : ""}`;
  const sorted = (zone: Zone) => entries.filter((e) => e.zone === zone).sort((a, b) => a.name.localeCompare(b.name));
  const parts: string[] = [];
  const cmd = sorted("commander");
  if (cmd.length) parts.push("Commander", ...cmd.map(line), "");
  parts.push("Deck", ...sorted("main").map(line));
  const maybe = sorted("maybe");
  if (maybe.length) parts.push("", "Maybeboard", ...maybe.map(line));
  return parts.join("\n") + "\n";
}
