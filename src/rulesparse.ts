// Parse the Magic: The Gathering Comprehensive Rules text file (published by Wizards of the
// Coast at magic.wizards.com/en/rules) into rule rows and glossary entries. Pure: used by the
// catalog builder and the tests.

export interface RuleRow {
  /** "1", "702", "702.124", "702.124a", or "glossary:Partner". */
  id: string;
  kind: "chapter" | "section" | "rule" | "subrule" | "glossary";
  /** Three-digit section ("702"); the chapter digit for chapters; "" for glossary. */
  section: string;
  parent: string | null;
  /** Section title for rules, the term for glossary entries. */
  title: string;
  text: string;
  sort: number;
}

export interface ParsedRules {
  effective: string | null;
  rules: RuleRow[];
}

/** Decode the rules file: it has shipped as UTF-8 (with or without BOM), UTF-16 and Windows-1252. */
export function decodeRulesFile(buf: Uint8Array): string {
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder("utf-16le").decode(buf.subarray(2));
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder("utf-16be").decode(buf.subarray(2));
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(buf).replace(/^﻿/, "");
  } catch {
    return new TextDecoder("windows-1252").decode(buf);
  }
}

const CHAPTER = /^(\d)\.\s+(\S.*)$/;
const SECTION = /^(\d{3})\.\s+(\S.*)$/;
const RULE = /^(\d{3})\.(\d+)\.\s+(\S.*)$/;
const SUBRULE = /^(\d{3})\.(\d+)([a-z]+)\s+(\S.*)$/;

export function parseRules(raw: string): ParsedRules {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n").map((l) => l.replace(/\s+$/, ""));
  const effective = raw.match(/effective as of ([A-Z][a-z]+ \d{1,2}, \d{4})/)?.[1] ?? null;

  // The table of contents repeats the chapter and section headings, so the body starts at the
  // last "1. ..." chapter line that comes before the glossary.
  const credits = lastIndex(lines, (l) => l.trim() === "Credits");
  const glossary = lastIndex(lines, (l) => l.trim() === "Glossary", credits < 0 ? lines.length : credits);
  const bodyEnd = glossary >= 0 ? glossary : lines.length;
  const body = lastIndex(lines, (l) => /^1\.\s+\S/.test(l.trim()), bodyEnd);
  if (body < 0) throw new Error("Could not find the start of the rules (\"1. Game Concepts\").");

  const rules: RuleRow[] = [];
  const sectionTitle = new Map<string, string>();
  let sort = 0;
  let last: RuleRow | null = null;
  for (let i = body; i < bodyEnd; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    let m: RegExpMatchArray | null;
    if ((m = line.match(SUBRULE))) {
      const parent = `${m[1]}.${m[2]}`;
      last = { id: `${parent}${m[3]}`, kind: "subrule", section: m[1]!, parent, title: sectionTitle.get(m[1]!) ?? "", text: m[4]!, sort: sort++ };
    } else if ((m = line.match(RULE))) {
      last = { id: `${m[1]}.${m[2]}`, kind: "rule", section: m[1]!, parent: m[1]!, title: sectionTitle.get(m[1]!) ?? "", text: m[3]!, sort: sort++ };
    } else if ((m = line.match(SECTION))) {
      sectionTitle.set(m[1]!, m[2]!);
      last = { id: m[1]!, kind: "section", section: m[1]!, parent: m[1]![0]!, title: m[2]!, text: m[2]!, sort: sort++ };
    } else if ((m = line.match(CHAPTER))) {
      last = { id: m[1]!, kind: "chapter", section: m[1]!, parent: null, title: m[2]!, text: m[2]!, sort: sort++ };
    } else {
      // "Example: ..." lines and wrapped text belong to the rule above.
      if (last && last.kind !== "chapter" && last.kind !== "section") last.text += "\n" + line;
      continue;
    }
    rules.push(last);
  }

  if (glossary >= 0) {
    const end = credits > glossary ? credits : lines.length;
    let term: RuleRow | null = null;
    for (let i = glossary + 1; i < end; i++) {
      const line = lines[i]!.trim();
      if (!line) {
        term = null;
        continue;
      }
      if (!term) {
        term = { id: `glossary:${line}`, kind: "glossary", section: "", parent: null, title: line, text: "", sort: sort++ };
        rules.push(term);
      } else {
        term.text += (term.text ? "\n" : "") + line;
      }
    }
  }

  // Keyword rules ("702.124. Partner") title their subrules, which helps search.
  const byId = new Map(rules.map((r) => [r.id, r]));
  for (const r of rules) {
    if (r.kind !== "subrule" || !r.parent) continue;
    const p = byId.get(r.parent);
    if (p && p.text.length <= 60 && !p.text.includes("\n")) r.title = `${r.title} — ${p.text}`;
  }
  // Drop glossary entries with no definition (stray lines) and de-duplicate ids.
  const seen = new Set<string>();
  return {
    effective,
    rules: rules.filter((r) => (r.kind !== "glossary" || r.text) && !seen.has(r.id) && seen.add(r.id)),
  };
}

function lastIndex(lines: string[], pred: (l: string) => boolean, before = lines.length): number {
  for (let i = Math.min(before, lines.length) - 1; i >= 0; i--) if (pred(lines[i]!)) return i;
  return -1;
}

/** Rule numbers mentioned in a rule's text ("See rule 702.124" -> ["702.124"]). */
export function ruleRefs(text: string): string[] {
  return [...new Set([...text.matchAll(/\b(\d{3}(?:\.\d+[a-z]?)?)\b/g)].map((m) => m[1]!).filter((x) => /^[1-9]\d{2}/.test(x)))];
}
