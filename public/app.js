// Deck Planner web UI. Plain JS, no build step. Every action calls the same tools the
// MCP server exposes: POST /api/tools/<name> with JSON arguments.

const view = document.getElementById("view");

// ---------- helpers ----------
async function tool(name, args = {}) {
  const res = await fetch(`/api/tools/${name}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(args), credentials: "same-origin" });
  let body = null;
  try { body = await res.json(); } catch { /* not JSON, e.g. an Access login page */ }
  if (res.status === 401 || (!body && res.redirected)) throw new Error("Your sign-in expired. Reload the page to sign in again.");
  if (!res.ok) throw new Error(body?.error ?? `Request failed (${res.status})`);
  return body;
}

/** Build elements without innerHTML so card text and names can never inject markup. */
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else if (k === "style") el.style.cssText = v; // CSSOM, allowed by the CSP (style attributes are not)
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
  return el;
}
const pct = (p) => `${Math.round((p ?? 0) * 100)}%`;
const usd = (x) => (x == null ? "—" : `$${Number(x).toFixed(2)}`);
const pill = (text, cls = "") => h("span", { class: `pill ${cls}` }, text);

/** replaceChildren that skips null/false (conditional sections). */
function fill(el, ...nodes) {
  el.replaceChildren(...nodes.flat().filter((n) => n !== null && n !== undefined && n !== false));
}
function show(...nodes) {
  fill(view, ...nodes);
}
function loading(text = "Loading…") {
  show(h("p", { class: "muted" }, text));
}
function errorBox(e) {
  return h("p", { class: "error", role: "alert" }, e?.message ?? String(e));
}
async function guarded(fn) {
  try { await fn(); } catch (e) { show(errorBox(e)); }
}

function confirmDialog(title, body, okLabel = "Confirm") {
  const d = document.getElementById("confirm-dialog");
  document.getElementById("confirm-title").textContent = title;
  document.getElementById("confirm-body").textContent = body;
  document.getElementById("confirm-ok").textContent = okLabel;
  d.returnValue = "";
  d.showModal();
  return new Promise((resolve) => d.addEventListener("close", () => { const ok = d.returnValue === "ok"; d.returnValue = ""; resolve(ok); }, { once: true }));
}

// ---------- routing ----------
const routes = { decks: renderDecks, search: renderSearch, pools: renderPools, proposals: renderProposals, deck: renderDeck };
function go(hash) { location.hash = hash; }
function route() {
  const [name, arg] = (location.hash.slice(1) || "decks").split("/");
  const tab = name === "deck" ? "decks" : name;
  for (const b of document.querySelectorAll(".tabs button")) {
    if (b.dataset.tab === tab) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  }
  (routes[name] ?? renderDecks)(arg ? decodeURIComponent(arg) : undefined);
}
document.querySelector(".tabs").addEventListener("click", (e) => { const t = e.target.closest("button[data-tab]"); if (t) go(t.dataset.tab); });
addEventListener("hashchange", route);

// ---------- decks ----------
async function renderDecks() {
  loading();
  await guarded(async () => {
    const { decks } = await tool("deck_list");
    show(
      h("div", { class: "row" }, h("h2", { class: "grow" }, "Decks"), h("button", { class: "primary", onclick: () => openImport() }, "Import a deck")),
      decks.length ? null : h("p", { class: "muted" }, "No decks yet. Import a list from Moxfield, Archidekt or a text file."),
      ...decks.map((d) =>
        h("div", { class: "card link", role: "link", tabindex: 0, onclick: () => go(`deck/${d.id}`), onkeydown: (e) => e.key === "Enter" && go(`deck/${d.id}`) },
          h("div", { class: "row" }, h("strong", { class: "grow" }, d.name), d.is_built ? pill("built", "ok") : null, d.pending_proposals ? pill(`${d.pending_proposals} proposal(s)`, "warn") : null),
          h("div", { class: "muted small" }, `${d.commanders ?? "No commander"} · ${d.card_count} cards · revision ${d.current_revision}`))),
    );
  });
}

async function renderDeck(id) {
  loading();
  await guarded(async () => {
    const d = await tool("deck_get", { deck_id: id });
    const v = d.validation;
    const a = d.analysis;
    const o = a.draw_odds;
    const byZone = (z) => d.cards.filter((c) => c.zone === z);
    const cardRow = (c) => h("tr", {},
      h("td", { class: "num" }, c.qty),
      h("td", {}, c.name, c.game_changer ? " " : null, c.game_changer ? pill("GC", "warn") : null),
      h("td", { class: "muted small" }, c.type_line.split(" — ")[0]),
      h("td", { class: "num" }, c.mv),
      h("td", { class: "num" }, d.is_built ? "" : c.missing ? h("span", { class: "bad" }, `need ${c.missing}`) : h("span", { class: "ok" }, "✓")));
    const cardTable = (rows) => h("div", { class: "table-wrap" }, h("table", {}, h("thead", {}, h("tr", {}, h("th", { class: "num" }, "#"), h("th", {}, "Card"), h("th", {}, "Type"), h("th", { class: "num" }, "MV"), h("th", { class: "num" }, "Owned"))), h("tbody", {}, rows.map(cardRow))));

    const exportBtn = h("button", { onclick: async () => {
      const e = await tool("deck_export", { deck_id: id });
      try { await navigator.clipboard.writeText(e.text); exportBtn.textContent = "Copied"; } catch { exportOut.textContent = e.text; exportOut.hidden = false; }
    } }, "Copy list");
    const exportOut = h("pre", { hidden: true });
    show(
      h("p", {}, h("a", { href: "#decks" }, "← Decks")),
      h("div", { class: "row" }, h("h2", { class: "grow" }, d.name), v.ok ? pill("legal", "ok") : pill(`${v.errors.length} problem(s)`, "bad"), pill(`bracket ≥ ${v.lowest_bracket_by_game_changers}`)),
      h("p", { class: "muted small" }, `${v.commanders.join(" + ") || "No commander"} · ${v.color_identity || "colorless"} · ${v.total_cards} cards · revision ${d.revision}`),
      h("div", { class: "row" },
        exportBtn,
        h("button", { onclick: () => openImport(id, d.name) }, "Re-import list"),
        h("label", { class: "inline" }, h("input", { type: "checkbox", checked: d.is_built, onchange: async (e) => { await tool("deck_update", { deck_id: id, is_built: e.target.checked }); renderDeck(id); } }), "Built (cards count as owned)")),
      exportOut,
      v.errors.length ? h("div", { class: "card" }, h("h3", { class: "bad" }, "Rules problems"), h("ul", {}, v.errors.map((x) => h("li", {}, x.message)))) : null,
      v.warnings.length ? h("details", {}, h("summary", { class: "warn" }, `${v.warnings.length} warning(s)`), h("ul", {}, v.warnings.map((x) => h("li", {}, x.message)))) : null,

      h("h2", {}, "At a glance"),
      h("div", { class: "stats" },
        stat("Lands", o.lands), stat("Cheap ramp", o.cheap_ramp), stat("Avg MV (nonland)", a.stats.avg_mv_nonland?.toFixed?.(2) ?? a.stats.avg_mv_nonland),
        stat("2–4 lands in opener", pct(o.p_opening_2_to_4_lands)),
        ...o.commander_on_curve.map((c) => stat(`${c.commander.split(",")[0]} on turn ${c.mana_value}`, pct(c.p_castable_on_curve_estimate))),
        d.ownership.missing_count !== undefined ? stat("Missing cards", `${d.ownership.missing_count} · ${usd(d.ownership.missing_cost_usd)}`) : null),
      h("h3", {}, "Mana curve (nonland)"), curveChart(a.curve_nonland),
      h("h3", {}, "Roles"), roleList(a.role_coverage),
      h("details", {}, h("summary", {}, "Draw odds details"),
        h("p", { class: "small" }, "Land drops on curve: ", Object.entries(o.p_land_drops_on_curve).map(([k, p]) => `${k.replace("turn_", "T")} ${pct(p)}`).join(" · ")),
        h("p", { class: "small" }, "Color sources: ", Object.entries(o.color_sources).filter(([, n]) => n).map(([c, n]) => `${c} ${n}`).join(" · ")),
        h("ul", { class: "small muted" }, o.assumptions.map((x) => h("li", {}, x)))),
      combosBlock(d.combos),
      h("h2", {}, "Cards"),
      ...["commander", "main", "maybe"].filter((z) => byZone(z).length).map((z) => h("div", {}, h("h3", {}, { commander: "Commander", main: "Main deck", maybe: "Maybeboard" }[z]), cardTable(byZone(z)))),
      h("h2", {}, "Proposals"),
      await proposalsFor(id),
    );
  });
}

function stat(label, value) {
  return h("div", { class: "stat" }, h("b", {}, value), h("span", { class: "muted small" }, label));
}
function curveChart(curve) {
  const buckets = curve?.buckets ?? curve?.curve ?? curve;
  const entries = Array.isArray(buckets) ? buckets.map((b) => [b.mv ?? b.label, b.count ?? b.qty]) : Object.entries(buckets ?? {}).sort((a, b) => parseInt(a[0]) - parseInt(b[0]));
  const max = Math.max(1, ...entries.map(([, n]) => Number(n) || 0));
  return h("div", { class: "table-wrap" }, h("table", {}, h("tbody", {}, entries.map(([mv, n]) => h("tr", {}, h("td", { class: "num", style: "width:3em" }, mv), h("td", {}, h("div", { class: "bar", style: `width:${(Number(n) / max) * 100}%` })), h("td", { class: "num", style: "width:3em" }, n))))));
}
function roleList(rc) {
  const counts = rc?.counts ?? {};
  return h("p", { class: "small" }, Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([r, n]) => `${r.replace(/_/g, " ")} ${n}`).join(" · ") || "No roles detected.", h("br"), h("span", { class: "muted" }, "Role labels are heuristics from card text."));
}
function combosBlock(c) {
  if (!c || (!c.complete.length && !c.near_miss.length)) return null;
  const item = (x) => h("li", {}, x.cards.join(" + "), x.missing.length ? h("span", { class: "warn" }, ` (missing ${x.missing.join(", ")})`) : null, x.requires.length ? h("span", { class: "muted" }, ` · also needs ${x.requires.map((r) => r.template).join(", ")}`) : null, h("span", { class: "muted small" }, ` → ${x.produces.join(", ")}`));
  return h("div", {}, h("h2", {}, "Combos"),
    c.complete.length ? h("div", {}, h("h3", {}, `In the deck (${c.complete.length})`), h("ul", {}, c.complete.map(item))) : null,
    c.near_miss.length ? h("details", {}, h("summary", {}, `One card away (${c.near_miss.length})`), h("ul", {}, c.near_miss.map(item))) : null,
    h("p", { class: "muted small" }, c.source));
}

// ---------- import ----------
const importDialog = document.getElementById("import-dialog");
const importForm = document.getElementById("import-form");
const importResult = document.getElementById("import-result");
const importCommit = document.getElementById("import-commit");
let previewId = null;

function openImport(deckId = "", name = "") {
  importForm.reset();
  importForm.elements.deck_id.value = deckId;
  importForm.elements.name.value = name;
  importForm.elements.commander.value = "";
  document.getElementById("import-title").textContent = deckId ? `Re-import ${name}` : "Import a deck";
  fill(importResult);
  importCommit.hidden = true;
  previewId = null;
  importDialog.showModal();
  importForm.elements.text.focus();
}
importDialog.querySelector("[data-close]").addEventListener("click", () => importDialog.close());
importForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = importForm.elements;
  fill(importResult, h("p", { class: "muted" }, "Checking…"));
  importCommit.hidden = true;
  try {
    const p = await tool("deck_import_preview", { text: f.text.value, name: f.name.value || undefined, deck_id: f.deck_id.value || undefined, commander: f.commander.value || undefined });
    previewId = p.preview_id;
    const v = p.validation;
    fill(importResult, 
      h("p", {}, h("strong", {}, p.deck_name), ` · ${p.cards_resolved} cards found · `, v.ok ? pill("legal", "ok") : pill(`${v.errors.length} problem(s)`, "bad")),
      p.commander_note || p.commander_candidates?.length > 1 ? h("div", { class: "card" },
        p.commander_note ? h("p", { class: "small" }, p.commander_note) : null,
        p.commander_candidates?.length ? commanderPickers(p.commander_candidates, v.commanders, (names) => { f.commander.value = names.join("\n"); importForm.requestSubmit(); }) : null) : null,
      p.unresolved.length ? h("div", {}, h("p", { class: "warn" }, `${p.unresolved.length} line(s) didn't match a card:`), h("ul", { class: "small" }, p.unresolved.map((u) => h("li", {}, `Line ${u.lineNo}: ${u.name}`, u.suggestions.length ? h("span", { class: "muted" }, ` (did you mean ${u.suggestions.join(", ")}?)`) : null)))) : null,
      p.warnings.length ? h("ul", { class: "small warn" }, p.warnings.map((w) => h("li", {}, `Line ${w.lineNo}: ${w.warning}`))) : null,
      v.errors.length ? h("ul", { class: "small bad" }, v.errors.slice(0, 10).map((x) => h("li", {}, x.message))) : null,
      h("p", { class: "muted small" }, p.next_step),
    );
    importCommit.hidden = !p.cards_resolved;
  } catch (err) {
    fill(importResult, errorBox(err));
  }
});
/** Commander plus an optional second commander (partners, backgrounds). */
function commanderPickers(candidates, current, apply) {
  const sel = (label, value, allowNone) => h("label", {}, label,
    h("select", { onchange: () => apply([a.value, b.value].filter(Boolean)) },
      allowNone ? h("option", { value: "" }, "None") : h("option", { value: "", disabled: true, selected: !value }, "Choose…"),
      candidates.map((n) => h("option", { value: n, selected: n === value }, n))));
  const a = sel("Commander", current[0], false).querySelector("select");
  const b = sel("Second commander (partner or background)", current[1], true).querySelector("select");
  return h("div", {}, a.parentElement, b.parentElement);
}

importCommit.addEventListener("click", async () => {
  importCommit.disabled = true;
  try {
    const r = await tool("deck_import_commit", { preview_id: previewId, name: importForm.elements.name.value || undefined });
    importDialog.close();
    go(`deck/${r.deck_id}`);
    route();
  } catch (err) {
    importResult.append(errorBox(err));
  } finally {
    importCommit.disabled = false;
  }
});

// ---------- search ----------
let lastSearch = { query: "", owned_only: false };
function renderSearch() {
  const results = h("div", { "aria-live": "polite" });
  const form = h("form", { onsubmit: async (e) => {
    e.preventDefault();
    lastSearch = { query: form.elements.q.value, owned_only: form.elements.owned.checked };
    await runSearch(results, 0);
  } },
    h("label", {}, "Scryfall-style search", h("input", { name: "q", type: "search", value: lastSearch.query, placeholder: "t:creature id<=ubr o:\"draw a card\" mv<=3", autocapitalize: "off", autocomplete: "off", spellcheck: "false" })),
    h("div", { class: "row" }, h("label", { class: "inline grow" }, h("input", { type: "checkbox", name: "owned", checked: lastSearch.owned_only }), "Only cards I own"), h("button", { class: "primary" }, "Search")));
  show(h("h2", {}, "Search cards"), form, h("p", { class: "muted small" }, "t: type · o: text · id<= color identity · c: color · mv<= · kw: keyword · usd< price · is:commander · combine with spaces, or, -"), results);
  if (lastSearch.query) runSearch(results, 0);
}
async function runSearch(target, offset) {
  fill(target, h("p", { class: "muted" }, "Searching…"));
  try {
    const r = await tool("card_search", { ...lastSearch, offset, limit: 50 });
    fill(target, resultsTable(r, (o) => runSearch(target, o)));
  } catch (e) { fill(target, errorBox(e)); }
}
function resultsTable(r, page) {
  return h("div", {},
    h("p", { class: "muted small" }, `${r.total} card(s)`),
    h("div", { class: "table-wrap" }, h("table", {},
      h("thead", {}, h("tr", {}, h("th", {}, "Card"), h("th", {}, "Cost"), h("th", {}, "Type"), h("th", { class: "num" }, "Price"), h("th", { class: "num" }, "Owned"))),
      h("tbody", {}, r.results.map((c) => h("tr", {}, h("td", {}, c.name, c.game_changer ? " " : null, c.game_changer ? pill("GC", "warn") : null), h("td", { class: "small" }, c.mana_cost ?? ""), h("td", { class: "small muted" }, c.type_line), h("td", { class: "num" }, usd(c.price_usd)), h("td", { class: "num" }, c.owned || "")))))),
    r.next_offset != null ? h("button", { onclick: () => page(r.next_offset) }, "More") : null);
}

// ---------- pools ----------
async function renderPools() {
  loading();
  await guarded(async () => {
    const [{ pools }, stats] = await Promise.all([tool("pool_list"), tool("pool_stats")]);
    const createForm = h("form", { class: "card", onsubmit: async (e) => {
      e.preventDefault();
      await tool("pool_create", { name: createForm.elements.name.value, kind: createForm.elements.kind.value });
      renderPools();
    } },
      h("h3", {}, "New pool"),
      h("div", { class: "row" }, h("input", { name: "name", required: true, placeholder: "e.g. Collection, Trade binder", class: "grow", style: "flex:1 1 12em;width:auto" }),
        h("select", { name: "kind", style: "width:auto" }, ["collection", "binder", "bulk", "wishlist", "other"].map((k) => h("option", { value: k }, k))),
        h("button", { class: "primary" }, "Create")));
    show(
      h("h2", {}, "My cards"),
      h("p", { class: "muted small" }, "Upload exports from ManaBox, Moxfield, Archidekt, Deckbox or Dragon Shield (CSV), or a plain list. Wishlists don't count as owned. Decks marked built also count as owned."),
      ...pools.map(poolCard),
      createForm,
      statsBlock(stats),
      h("h2", {}, "What can I build?"),
      fitsForm(),
    );
  });
}

function poolCard(p) {
  const status = h("div", { "aria-live": "polite", class: "small" });
  const file = h("input", { type: "file", accept: ".csv,.txt,text/csv,text/plain" });
  const replace = h("input", { type: "checkbox" });
  return h("div", { class: "card" },
    h("div", { class: "row" }, h("strong", { class: "grow" }, p.name), pill(p.kind), p.counts_as_owned ? null : pill("not owned")),
    h("p", { class: "muted small" }, `${p.total_cards} cards · ${p.unique_cards} unique`),
    h("div", { class: "row" }, file, h("label", { class: "inline" }, replace, "Replace existing cards"),
      h("button", { onclick: async () => {
        if (!file.files[0]) return;
        if (replace.checked && !(await confirmDialog(`Replace ${p.name}?`, "This removes the cards currently in the pool before adding the file.", "Replace"))) return;
        await uploadPool(p.id, file.files[0], replace.checked, status);
      } }, "Upload"),
      h("button", { class: "danger", onclick: async () => {
        if (!(await confirmDialog(`Delete ${p.name}?`, "The pool and all its cards are removed. This can't be undone.", "Delete"))) return;
        await tool("pool_delete", { pool_id: p.id, confirm: true });
        renderPools();
      } }, "Delete")),
    status);
}

/** Split big files into chunks so each request stays inside the Worker's limits. */
async function uploadPool(poolId, file, replace, status) {
  const text = await file.text();
  const lines = text.split(/\r?\n/);
  // A CSV header has commas and doesn't start with a quantity; a text list ("2 Name (SET) 12") does.
  const first = lines[0] ?? "";
  const isCsv = /\.csv$/i.test(file.name) || (first.includes(",") && !/^\s*\d+x?\s/i.test(first));
  const header = isCsv ? lines.shift() : null;
  // A quoted field may contain a newline; keep chunking on line counts but re-join any
  // line that leaves a quote open.
  const records = [];
  let buf = null;
  for (const line of lines) {
    buf = buf === null ? line : `${buf}\n${line}`;
    if (((buf.match(/"/g) ?? []).length % 2) === 0) { if (buf.trim()) records.push(buf); buf = null; }
  }
  if (buf && buf.trim()) records.push(buf);
  const size = 1500;
  let imported = 0, copies = 0;
  const unresolved = [];
  for (let i = 0; i < records.length; i += size) {
    status.textContent = `Uploading ${Math.min(i + size, records.length)} of ${records.length}…`;
    const r = await tool("pool_import", { pool_id: poolId, text: records.slice(i, i + size).join("\n"), header: header ?? undefined, mode: replace && i === 0 ? "replace" : "append" });
    imported += r.rows_imported;
    copies += r.copies_imported;
    unresolved.push(...r.unresolved.map((u) => u.name));
  }
  fill(status, 
    h("p", { class: "ok" }, `Imported ${imported} rows (${copies} cards).`),
    unresolved.length ? h("details", {}, h("summary", { class: "warn" }, `${unresolved.length} row(s) didn't match a card`), h("p", {}, unresolved.slice(0, 200).join(", "))) : null,
    h("button", { onclick: () => renderPools() }, "Refresh"));
}

function statsBlock(s) {
  const t = s.totals;
  const max = Math.max(1, ...s.by_color_identity.map((r) => r.unique_cards));
  return h("div", {},
    h("h2", {}, "Collection analytics"),
    h("div", { class: "stats" }, stat("Cards", t.copies), stat("Unique", t.unique_cards), stat("Value (approx.)", usd(t.value_usd)), stat("Game Changers", s.game_changers.length), stat("Possible commanders", s.commander_candidates.count)),
    h("h3", {}, "By color identity"),
    h("div", { class: "table-wrap" }, h("table", {}, h("tbody", {}, s.by_color_identity.slice(0, 32).map((r) => h("tr", {}, h("td", { style: "width:4em" }, r.color_identity), h("td", {}, h("div", { class: "bar", style: `width:${(r.unique_cards / max) * 100}%` })), h("td", { class: "num", style: "width:4em" }, r.unique_cards)))))),
    h("h3", {}, "By type"), h("p", { class: "small" }, s.by_type.map((r) => `${r.type} ${r.unique_cards}`).join(" · ")),
    h("details", {}, h("summary", {}, "Most valuable cards"), h("ul", { class: "small" }, s.most_valuable.map((c) => h("li", {}, `${c.name} — ${usd(c.price_usd)}${c.qty > 1 ? ` ×${c.qty}` : ""}`)))),
    s.game_changers.length ? h("details", {}, h("summary", {}, "Game Changers you own"), h("p", { class: "small" }, s.game_changers.map((c) => c.name).join(", "))) : null,
    h("p", { class: "muted small" }, s.price_note));
}

function fitsForm() {
  const out = h("div", { "aria-live": "polite" });
  const form = h("form", { onsubmit: async (e) => {
    e.preventDefault();
    fill(out, h("p", { class: "muted" }, "Checking your cards…"));
    try {
      const r = await tool("pool_fits_commander", { commander: form.elements.c.value });
      fill(out, 
        h("p", {}, h("strong", {}, r.commander), ` (${r.color_identity}): you own ${r.owned_cards_in_identity} cards in these colors, ${r.nonlands_in_identity} nonland and ${r.lands_in_identity} lands.`),
        h("p", { class: "small" }, Object.entries(r.by_role).map(([k, n]) => `${k.replace(/_/g, " ")} ${n}`).join(" · ")),
        combosBlock(r.combos) ?? h("p", { class: "muted small" }, "No combos found with your cards."),
        h("p", { class: "muted small" }, r.note));
    } catch (err) { fill(out, errorBox(err)); }
  } }, h("div", { class: "row" }, h("input", { name: "c", required: true, placeholder: "Commander name", class: "grow", style: "flex:1 1 12em;width:auto" }), h("button", { class: "primary" }, "Check")));
  return h("div", {}, form, out);
}

// ---------- proposals ----------
async function proposalsFor(deckId) {
  const { proposals } = await tool("proposal_list", { deck_id: deckId });
  if (!proposals.length) return h("p", { class: "muted small" }, "No proposals yet. Ask your AI assistant to suggest changes; they show up here for review.");
  return h("div", {}, proposals.map(proposalCard));
}
async function renderProposals() {
  loading();
  await guarded(async () => {
    const { proposals } = await tool("proposal_list", { status: "pending" });
    show(h("h2", {}, "Pending proposals"), proposals.length ? h("div", {}, proposals.map(proposalCard)) : h("p", { class: "muted" }, "Nothing waiting for review."));
  });
}
function proposalCard(p) {
  const body = h("div", {});
  const stale = p.status === "pending" && p.current_revision !== p.base_revision;
  return h("div", { class: "card" },
    h("div", { class: "row" }, h("strong", { class: "grow" }, p.title || "Untitled proposal"), pill(p.status, p.status === "applied" ? "ok" : p.status === "rejected" ? "" : "warn"), stale ? pill("out of date", "bad") : null),
    h("p", { class: "muted small" }, `${p.deck_name} · ${p.items} change(s) · against revision ${p.base_revision} · from ${p.created_via}`),
    h("button", { onclick: async (e) => {
      e.target.remove();
      const full = await tool("proposal_get", { proposal_id: p.id });
      fill(body, 
        full.rationale ? h("p", {}, full.rationale) : null,
        h("ul", {}, full.items.map((i) => h("li", {}, h("span", { class: i.action === "add" ? "ok" : "bad" }, i.action === "add" ? `+${i.qty} ` : `−${i.qty} `), i.name, i.zone !== "main" ? ` (${i.zone})` : "", i.reason ? h("span", { class: "muted small" }, ` — ${i.reason}`) : null))),
        full.validation?.ok === false ? h("p", { class: "bad small" }, `Resulting deck has ${full.validation.errors.length} rules problem(s).`) : null,
        full.status === "pending" && !full.stale ? h("div", { class: "row end" },
          h("button", { onclick: async () => { await tool("proposal_reject", { proposal_id: p.id }); route(); } }, "Reject"),
          h("button", { class: "primary", onclick: async () => {
            if (!(await confirmDialog("Apply these changes?", `This makes revision ${full.base_revision + 1} of ${full.deck_name}. Earlier revisions are kept.`, "Apply"))) return;
            try { await tool("proposal_apply", { proposal_id: p.id, expected_revision: full.base_revision }); route(); } catch (err) { body.append(errorBox(err)); }
          } }, "Apply")) : null);
    } }, "Review"),
    body);
}

// ---------- start ----------
(async () => {
  try {
    const me = await fetch("/api/me", { credentials: "same-origin" }).then((r) => (r.ok ? r.json() : null));
    if (me) document.getElementById("me").textContent = me.email;
    const s = await tool("catalog_status");
    document.getElementById("footer").textContent = `${s.ready ? `${s.cards.toLocaleString()} cards` : "Card catalog not loaded yet"}${s.snapshot ? ` · ${s.snapshot.id}` : ""} · ${s.attribution}`;
  } catch { /* the view shows errors */ }
  route();
})();
