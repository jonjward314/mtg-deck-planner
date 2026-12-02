// Deck Planner web UI. Plain JS, no build step. Every action calls the same tools the
// MCP server exposes: POST /api/tools/<name> with JSON arguments.

const view = document.getElementById("view");

// Lets the browser offer "Install app" / "Add to Home Screen". The worker caches nothing.
if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});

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
const routes = { decks: renderDecks, search: renderSearch, pools: renderCollection, proposals: renderProposals, deck: renderDeck };
function go(hash) { location.hash = hash; }
function route() {
  const [name, arg] = (location.hash.slice(1) || "decks").split("/");
  const tab = name === "deck" ? "decks" : name;
  for (const b of document.querySelectorAll(".tabs button")) {
    if (b.dataset.tab === tab) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  }
  view.classList.toggle("wide", name === "deck" || name === "search" || (name === "pools" && arg !== "manage"));
  hidePeek();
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

      cardsSection(d),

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
      await notesFor(id, d.revision),
      await analysesFor(id),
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

// ---------- the cards in a deck ----------
const TYPE_ORDER = ["Creature", "Planeswalker", "Instant", "Sorcery", "Artifact", "Enchantment", "Battle", "Land", "Other"];
/** Group by the front face. A creature land counts as a creature. */
function typeOf(c) {
  const front = c.type_line.split(" // ")[0];
  return ["Creature", "Land", "Planeswalker", "Instant", "Sorcery", "Artifact", "Enchantment", "Battle"].find((t) => front.includes(t)) ?? "Other";
}
const GROUPINGS = {
  type: { label: "Type", of: typeOf, order: (a, b) => TYPE_ORDER.indexOf(a) - TYPE_ORDER.indexOf(b) },
  mv: { label: "Mana value", of: (c) => (typeOf(c) === "Land" ? "Land" : c.mv >= 7 ? "MV 7+" : `MV ${Math.floor(c.mv)}`), order: (a, b) => (a === "Land") - (b === "Land") || a.localeCompare(b) },
  role: { label: "Role", of: (c) => (c.roles[0] ? c.roles[0].replace(/_/g, " ").replace(/^./, (x) => x.toUpperCase()) : "No role"), order: (a, b) => (a === "No role") - (b === "No role") || a.localeCompare(b) },
};
const VIEWS = { stacks: "Stacks", grid: "Grid", list: "List" };

function savedChoice(key, allowed, fallback) {
  try { const v = localStorage.getItem(key); if (v && Object.hasOwn(allowed, v)) return v; } catch { /* private window */ }
  return fallback;
}
function saveChoice(key, value) {
  try { localStorage.setItem(key, value); } catch { /* private window */ }
}

const manaCost = (c) => c.mana_cost.replace(/\s*\/\/\s*$/, "");
const imageUrl = (id, face = "front") => `https://cards.scryfall.io/normal/${face}/${id[0]}/${id[1]}/${id}.jpg`;

/** Card picture, falling back to the name if there is none or it won't load. */
function cardImage(c) {
  const fallback = () => h("span", { class: "noimage" }, h("b", {}, c.name), h("span", { class: "small" }, manaCost(c)), h("span", { class: "muted small" }, c.type_line));
  if (!c.image_id) return fallback();
  const img = h("img", { src: imageUrl(c.image_id), alt: c.name, loading: "lazy", width: 488, height: 680, referrerpolicy: "no-referrer", onerror: () => img.replaceWith(fallback()) });
  return img;
}

const peek = document.getElementById("card-peek");
function hidePeek() { peek.hidden = true; }
/** Large preview beside the pointer's side of the screen; mouse only, touch uses the dialog. */
function showPeek(e, c) {
  if (e.pointerType !== "mouse" || !c.image_id || innerWidth < 700) return;
  peek.src = imageUrl(c.image_id);
  peek.classList.toggle("left", e.clientX > innerWidth / 2);
  peek.hidden = false;
}
const peekEvents = (c) => ({ onpointerenter: (e) => showPeek(e, c), onpointerleave: hidePeek });

const cardDialog = document.getElementById("card-dialog");
function openCard(c, built) {
  hidePeek();
  fill(document.getElementById("card-detail"),
    h("h1", { id: "card-title" }, c.name),
    ...cardPicture(c),
    h("p", { class: "small" }, [c.type_line, manaCost(c), `${c.qty} in deck`, c.price_usd == null ? null : usd(c.price_usd)].filter(Boolean).join(" · ")),
    h("p", { class: "small" }, built || c.zone === "maybe" ? null : c.missing ? h("span", { class: "bad" }, `You need ${c.missing} more.`) : h("span", { class: "ok" }, "You own this."), c.game_changer ? " " : null, c.game_changer ? pill("Game Changer", "warn") : null),
    c.roles.length ? h("p", { class: "muted small" }, `Roles: ${c.roles.map((r) => r.replace(/_/g, " ")).join(", ")}`) : null);
  cardDialog.showModal();
}

function cardPicture(c) {
  let face = "front";
  const picture = h("div", { class: "detail-image" }, cardImage(c));
  // Only double-faced cards have a second picture; ask for it and offer the flip if it exists.
  const flip = h("button", { type: "button", hidden: true, onclick: () => {
    face = face === "front" ? "back" : "front";
    picture.querySelector("img").src = imageUrl(c.image_id, face);
  } }, "Other side");
  if (c.image_id && c.name.includes(" // ")) {
    const probe = new Image();
    probe.referrerPolicy = "no-referrer";
    probe.onload = () => { flip.hidden = false; };
    probe.src = imageUrl(c.image_id, "back");
  }
  return [picture, flip];
}

function cardsSection(d) {
  const out = h("div", {});
  let view = savedChoice("deck.view", VIEWS, "stacks");
  let grouping = savedChoice("deck.group", GROUPINGS, "type");
  const missingOnly = h("input", { type: "checkbox", onchange: () => draw() });
  const filter = h("input", { type: "search", placeholder: "Name or type", autocomplete: "off", oninput: () => draw() });
  const select = (options, value, onpick) => h("select", { onchange: (e) => onpick(e.target.value) }, Object.entries(options).map(([k, v]) => h("option", { value: k, selected: k === value }, v)));
  const controls = h("div", { class: "filters" },
    h("label", {}, "Filter cards", filter),
    h("label", {}, "View", select(VIEWS, view, (v) => { view = v; saveChoice("deck.view", v); draw(); })),
    h("label", {}, "Group by", select(Object.fromEntries(Object.entries(GROUPINGS).map(([k, g]) => [k, g.label])), grouping, (v) => { grouping = v; saveChoice("deck.group", v); draw(); })),
    d.is_built ? null : h("label", { class: "inline" }, missingOnly, "Only cards I'm missing"));

  const badges = (c) => [
    c.qty > 1 ? h("span", { class: "badge qty" }, `×${c.qty}`) : null,
    !d.is_built && c.missing ? h("span", { class: "badge need" }, `need ${c.missing}`) : null,
  ];
  const tile = (c) => h("li", {}, h("button", { type: "button", class: "tile", "aria-label": `${c.qty} ${c.name}`, onclick: () => openCard(c, d.is_built), ...peekEvents(c) }, cardImage(c), badges(c)));
  const row = (c) => h("li", {}, h("button", { type: "button", class: "line", onclick: () => openCard(c, d.is_built), ...peekEvents(c) },
    h("span", { class: "count" }, c.qty), h("span", { class: "grow" }, c.name, c.game_changer ? " " : null, c.game_changer ? pill("GC", "warn") : null),
    !d.is_built && c.missing ? h("span", { class: "bad small" }, `need ${c.missing}`) : null,
    h("span", { class: "muted small" }, manaCost(c))));

  function draw() {
    hidePeek();
    const words = filter.value.toLowerCase().split(/\s+/).filter(Boolean);
    const cards = d.cards.filter((c) => words.every((w) => `${c.name} ${c.type_line}`.toLowerCase().includes(w)) && (!missingOnly.checked || c.missing));
    const g = GROUPINGS[grouping];
    const groups = new Map();
    for (const c of cards) {
      const name = c.zone === "commander" ? "Commander" : c.zone === "maybe" ? "Maybeboard" : g.of(c);
      if (!groups.has(name)) groups.set(name, []);
      groups.get(name).push(c);
    }
    const rank = (n) => (n === "Commander" ? 0 : n === "Maybeboard" ? 2 : 1);
    const names = [...groups.keys()].sort((a, b) => rank(a) - rank(b) || g.order(a, b));
    fill(out, names.length ? h("div", { class: `deck-${view}` }, names.map((name) => {
      const list = groups.get(name).sort((a, b) => a.mv - b.mv || a.name.localeCompare(b.name));
      const count = list.reduce((n, c) => n + c.qty, 0);
      const cost = list.reduce((n, c) => n + (c.price_usd ?? 0) * c.qty, 0);
      return h("section", { class: "group" }, h("h3", {}, `${name} (${count})`, h("span", { class: "muted small" }, ` ${usd(cost)}`)), h("ul", {}, list.map(view === "list" ? row : tile)));
    })) : h("p", { class: "muted small" }, "No cards match."));
  }
  draw();
  return h("section", {}, h("h2", {}, "Cards"), controls, out, h("p", { class: "muted small" }, "Card images from Scryfall. Select a card for details."));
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
const COLORS = { w: "White", u: "Blue", b: "Black", r: "Red", g: "Green", c: "Colorless" };
const CARD_TYPES = ["Creature", "Instant", "Sorcery", "Artifact", "Enchantment", "Planeswalker", "Land"];
const SORTS = { name: "Name", "owned-down": "Most copies", "price-up": "Price, low to high", "price-down": "Price, high to low", mv: "Mana value, low to high", released: "First printed, oldest first", "released-down": "First printed, newest first" };
const emptySearch = () => ({ text: "", rules: "", colors: [], types: [], mv: [], maxPrice: "", owned: false, commander: false, gameChanger: false, illegal: false, pool: "", sort: "name" });
// The Search tab and the collection each keep their own filters; "search" is the one on screen.
const filters = { all: emptySearch(), mine: emptySearch() };
let search = filters.all;

/** Turn the filters into the Scryfall-style query the server already understands. */
/** "t:elf" and "mv<=2" are queries; anything else in the name box is part of a name. */
const isSyntax = (text) => /(^|[\s(-])[a-z]+(:|<=|>=|!=|<|>|=)\S/i.test(text);
function buildQuery(s) {
  const any = (terms) => (terms.length > 1 ? `(${terms.join(" or ")})` : terms[0]);
  const letters = s.colors.filter((c) => c !== "c").join("");
  const typed = s.text.trim();
  return [
    isSyntax(typed) ? `(${typed})` : null,
    s.rules.trim() ? `o:"${s.rules.trim().replace(/"/g, "")}"` : null,
    s.colors.length ? `id<=${letters || "c"}` : null,
    s.types.length ? any(s.types.map((t) => `t:${t.toLowerCase()}`)) : null,
    s.mv.length ? any(s.mv.map((n) => (n === 7 ? "mv>=7" : `mv=${n}`))) : null,
    Number(s.maxPrice) > 0 ? `usd<=${Number(s.maxPrice)}` : null,
    s.commander ? "is:commander" : null,
    s.gameChanger ? "is:gamechanger" : null,
  ].filter(Boolean).join(" ");
}

function renderSearch() { renderBrowser(false); }

/** Card search over everything, or (collection) over what you own. */
function renderBrowser(collection) {
  const key = collection ? "mine" : "all";
  search = filters[key];
  const results = h("div", { "aria-live": "polite" });
  let timer = 0, latest = 0;
  const later = () => { clearTimeout(timer); timer = setTimeout(run, 350); };
  const now = () => { clearTimeout(timer); run(); };

  /** A row of on/off buttons that edit one list in the search. */
  const toggles = (legend, key, options, cls = () => "") => h("fieldset", { class: "chips" }, h("legend", {}, legend),
    options.map(([value, text, title]) => h("button", { type: "button", class: `chip ${cls(value)}`, title, "aria-label": title, "aria-pressed": String(search[key].includes(value)), onclick: (e) => {
      const on = !search[key].includes(value);
      // Colorless stands alone: picking it clears the colors, and the other way round.
      if (on && key === "colors") {
        search.colors = value === "c" ? [] : search.colors.filter((c) => c !== "c");
        for (const b of e.target.parentElement.querySelectorAll("button")) if (value === "c" || b.classList.contains("mana-c")) b.setAttribute("aria-pressed", "false");
      }
      search[key] = on ? [...search[key], value] : search[key].filter((v) => v !== value);
      e.target.setAttribute("aria-pressed", String(on));
      now();
    } }, text)));
  const field = (label, key, attrs) => h("label", {}, label, h("input", { value: search[key], autocomplete: "off", autocapitalize: "off", spellcheck: "false", ...attrs, oninput: (e) => { search[key] = e.target.value; later(); } }));
  const check = (label, key) => h("label", { class: "inline" }, h("input", { type: "checkbox", checked: search[key], onchange: (e) => { search[key] = e.target.checked; now(); } }), label);

  const form = h("form", { class: "search-form", onsubmit: (e) => { e.preventDefault(); now(); } },
    h("div", { class: "filters" },
      field("Card name", "text", { type: "search", placeholder: "Name, or a query like t:elf mv<=2" }),
      field("Rules text", "rules", { type: "search", placeholder: "draw a card" }),
      h("button", { class: "primary" }, "Search")),
    h("details", { class: "card", open: innerWidth >= 700 || activeFilters() > 0 }, h("summary", {}, "Filters"),
      h("div", { class: "filter-grid" },
        toggles("Fits in these colors", "colors", Object.entries(COLORS).map(([k, name]) => [k, k.toUpperCase(), name]), (k) => `mana mana-${k}`),
        toggles("Type", "types", CARD_TYPES.map((t) => [t, t, t])),
        toggles("Mana value", "mv", [0, 1, 2, 3, 4, 5, 6, 7].map((n) => [n, n === 7 ? "7+" : String(n), `Mana value ${n === 7 ? "7 or more" : n}`]))),
      h("div", { class: "row" },
        collection ? null : check("Only cards I own", "owned"), check("Can be my commander", "commander"), check("Game Changers", "gameChanger"), collection ? null : check("Include banned and illegal", "illegal")),
      h("div", { class: "filters" },
        field("Highest price (USD)", "maxPrice", { type: "number", min: 0, step: "any", inputmode: "decimal" }),
        h("label", {}, "Sort by", h("select", { onchange: (e) => { search.sort = e.target.value; now(); } }, Object.entries(SORTS).filter(([k]) => collection || k !== "owned-down").map(([k, text]) => h("option", { value: k, selected: k === search.sort }, text)))),
        h("button", { type: "button", onclick: () => { filters[key] = emptySearch(); renderBrowser(collection); } }, "Clear"))));

  async function run() {
    const mine = ++latest;
    const query = buildQuery(search);
    const typed = search.text.trim();
    const name = typed && !isSyntax(typed) ? typed : undefined;
    if (!collection && !query && !name && !search.owned) {
      fill(results, h("p", { class: "muted" }, "Type a name or pick a filter to see cards."));
      return;
    }
    const [order, direction] = search.sort.split("-");
    const args = { query, name, order, descending: direction === "down", limit: 60,
      // Your own cards are all shown, legal in Commander or not.
      ...(collection ? { pool_ids: search.pool ? [search.pool] : undefined, include_illegal: true } : { owned_only: search.owned, include_illegal: search.illegal }) };
    const status = h("p", { class: "muted small" }, "Searching…");
    const grid = h("ul", { class: "result-grid" });
    const foot = h("div", {});
    results.classList.add("busy");
    async function page(offset) {
      const r = await tool(collection ? "pool_search" : "card_search", { ...args, offset });
      if (mine !== latest) return;
      const none = collection && !query && !name ? "No cards here yet. Add them under Upload and statistics." : "No cards match. Try removing a filter.";
      status.textContent = r.total ? `${r.total.toLocaleString()} ${collection ? "different " : ""}card${r.total === 1 ? "" : "s"}` : none;
      grid.append(...r.results.map(resultTile));
      fill(foot, r.next_offset == null ? null : h("button", { onclick: async (e) => {
        e.target.disabled = true;
        try { await page(r.next_offset); } catch (err) { fill(foot, errorBox(err)); }
      } }, `Show more (${(r.total - r.next_offset).toLocaleString()} left)`));
    }
    try {
      await page(0);
      if (mine === latest) fill(results, status, grid, foot);
    } catch (e) { if (mine === latest) fill(results, errorBox(e)); }
    if (mine === latest) results.classList.remove("busy");
  }

  if (!collection) {
    show(h("h2", {}, "Search cards"), form, results);
    run();
    return;
  }
  const totals = h("p", { class: "muted small" });
  const pool = h("select", { onchange: (e) => { search.pool = e.target.value; summarize(); now(); } }, h("option", { value: "" }, "All my cards"));
  form.querySelector(".filters").prepend(h("label", {}, "Showing", pool));
  show(h("h2", {}, "My cards"), cardsNav(false), totals, form, results);
  let summary = 0;
  async function summarize() {
    const mine = ++summary;
    totals.textContent = "";
    try {
      const s = await tool("pool_stats", { pool_ids: search.pool ? [search.pool] : undefined });
      if (mine !== summary || !s.totals.copies) return;
      totals.textContent = `${search.pool ? "In this pool" : "In your pools"}: ${s.totals.copies.toLocaleString()} cards, ${s.totals.unique_cards.toLocaleString()} different, about ${usd(s.totals.value_usd)}.${search.pool ? "" : " Cards in built decks are listed below too."}`;
    } catch { /* the list below reports errors */ }
  }
  tool("pool_list").then(({ pools }) => {
    pool.append(...pools.map((p) => h("option", { value: p.id }, `${p.name}${p.counts_as_owned ? "" : " (not owned)"}`)));
    // A pool deleted since the last visit falls back to everything.
    if (search.pool && !pools.some((p) => p.id === search.pool)) search.pool = "";
    pool.value = search.pool;
    summarize();
    run();
  }).catch((e) => fill(results, errorBox(e)));
}
const activeFilters = () => search.colors.length + search.types.length + search.mv.length + [search.maxPrice, search.owned, search.commander, search.gameChanger, search.illegal].filter(Boolean).length;

function resultTile(c) {
  const copies = c.in_pools ?? c.owned;
  return h("li", {},
    h("button", { type: "button", class: "tile", "aria-label": c.name, onclick: () => openSearchCard(c), ...peekEvents(c) },
      cardImage(c), copies ? h("span", { class: "badge qty" }, c.in_pools === undefined ? `own ${copies}` : `×${copies}`) : null),
    h("p", { class: "caption small" }, h("span", {}, usd(c.price_usd)), c.game_changer ? pill("GC", "warn") : null));
}

async function openSearchCard(c) {
  hidePeek();
  const more = h("div", {}, h("p", { class: "muted small" }, "Loading details…"));
  fill(document.getElementById("card-detail"),
    h("h1", { id: "card-title" }, c.name),
    ...cardPicture(c),
    h("p", { class: "small" }, [c.type_line, manaCost(c), c.price_usd == null ? null : usd(c.price_usd)].filter(Boolean).join(" · ")),
    h("p", { class: "small" }, c.owned ? h("span", { class: "ok" }, `You own ${c.owned}.`) : h("span", { class: "muted" }, "Not in your cards."), c.game_changer ? " " : null, c.game_changer ? pill("Game Changer", "warn") : null),
    more);
  cardDialog.showModal();
  try {
    const full = await tool("card_get", { card: c.oracle_id });
    fill(more,
      full.legalities?.commander === "legal" ? null : h("p", { class: "bad small" }, "Not legal in Commander."),
      full.roles?.length ? h("p", { class: "muted small" }, `Roles: ${full.roles.map((r) => r.replace(/_/g, " ")).join(", ")}`) : null,
      full.rulings.length ? h("details", {}, h("summary", {}, `Rulings (${full.rulings.length})`), h("ul", { class: "small" }, full.rulings.map((r) => h("li", {}, r.text)))) : null);
  } catch (e) { fill(more, errorBox(e)); }
}

// ---------- pools ----------
/** "My cards" opens on the cards themselves; uploads and statistics are one step away. */
function renderCollection(sub) {
  return sub === "manage" ? renderPools() : renderBrowser(true);
}
const cardsNav = (managing) => h("div", { class: "row" },
  h("a", { class: "chip-link", href: "#pools", "aria-current": managing ? null : "page" }, "Browse cards"),
  h("a", { class: "chip-link", href: "#pools/manage", "aria-current": managing ? "page" : null }, "Upload and statistics"));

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
      cardsNav(true),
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

// ---------- notes and saved analyses ----------
const NOTE_LABELS = { observation: "observation", decision: "decision", rejected: "rejected idea", question: "open question" };
const NOTE_PILLS = { decision: "ok", rejected: "bad", question: "warn" };
const label = (key) => String(key).replace(/_/g, " ");
/** The database stores UTC as "YYYY-MM-DD HH:MM:SS". */
const day = (utc) => new Date(`${utc.replace(" ", "T")}Z`).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
const byline = (x, revision) => `revision ${x.revision}${x.revision === revision ? "" : ` (deck is now ${revision})`} · ${day(x.created_at)} · from ${x.created_via}`;

async function notesFor(deckId, revision) {
  const list = h("div", { "aria-live": "polite" });
  const kind = h("select", { onchange: () => load() }, h("option", { value: "" }, "All kinds"), Object.entries(NOTE_LABELS).map(([k, text]) => h("option", { value: k }, text)));
  const history = h("input", { type: "checkbox", onchange: () => load() });
  const search = h("input", { type: "search", placeholder: "Words in a note", autocomplete: "off" });
  const form = h("form", { class: "filters", onsubmit: (e) => { e.preventDefault(); load(); } },
    h("label", {}, "Search notes", search), h("label", {}, "Kind", kind), h("button", {}, "Search"),
    h("label", { class: "inline" }, history, "Show replaced and retracted"));
  // Only the latest request may draw, so a slow earlier one can't overwrite it.
  let latest = 0;
  async function load(offset = 0) {
    const mine = ++latest;
    try {
      const r = await tool("deck_note_search", { deck_id: deckId, query: search.value || undefined, kind: kind.value || undefined, include_inactive: history.checked, limit: 25, offset });
      if (mine !== latest) return;
      const filtered = search.value || kind.value || history.checked;
      form.hidden = !r.total && !filtered;
      const next = offset + r.notes.length;
      const more = next < r.total ? h("button", { onclick: () => { more.remove(); load(next); } }, `More (${r.total - next})`) : null;
      const found = [...r.notes.map((n) => noteCard(n, revision)), more].filter(Boolean);
      if (offset) list.append(...found);
      else if (found.length) fill(list, found);
      else fill(list, h("p", { class: "muted small" }, filtered ? "No notes match." : "No notes yet. Ask your AI assistant to record observations and decisions about this deck."));
    } catch (e) { if (mine === latest) fill(list, errorBox(e)); }
  }
  await load();
  return h("section", {}, h("h2", {}, "Notes"), form, list);
}

function noteCard(n, revision) {
  const inactive = n.status !== "active";
  return h("article", { class: inactive ? "card inactive" : "card" },
    h("div", { class: "row" }, h("strong", { class: "grow" }, n.title), pill(NOTE_LABELS[n.kind] ?? n.kind, NOTE_PILLS[n.kind]), inactive ? pill(n.status === "superseded" ? "replaced" : n.status, "warn") : null),
    n.body ? h("p", { class: "prose" }, n.body) : null,
    n.cards.length ? h("p", { class: "small" }, "Cards: ", n.cards.join(", ")) : null,
    n.change_reason ? h("p", { class: "small" }, n.status === "retracted" ? "Retracted because: " : "Changed because: ", n.change_reason) : null,
    h("p", { class: "muted small" }, [byline(n, revision), ...n.tags.map((t) => `#${t}`)].join(" · ")));
}

async function analysesFor(deckId) {
  let body;
  try {
    const r = await tool("deck_analysis_history", { deck_id: deckId, limit: 50 });
    body = r.analyses.length
      ? r.analyses.map((a) => analysisCard(a, r.current_revision))
      : h("p", { class: "muted small" }, "No saved analyses yet. Ask your AI assistant to save one so you can compare revisions.");
  } catch (e) { body = errorBox(e); }
  return h("section", {}, h("h2", {}, "Saved analyses"), body);
}

function analysisCard(a, revision) {
  const findings = Object.keys(a.findings ?? {}).length;
  return h("article", { class: "card" },
    h("div", { class: "row" }, h("strong", { class: "grow" }, a.title), pill(a.kind), a.outdated ? pill("older revision", "warn") : pill("current", "ok")),
    a.summary ? h("p", { class: "prose" }, a.summary) : null,
    findings ? h("details", {}, h("summary", {}, "Findings"), valueTree(a.findings)) : null,
    h("details", {}, h("summary", {}, "Deck numbers at the time"), valueTree(a.metrics)),
    h("p", { class: "muted small" }, byline(a, revision)));
}

/** Findings are free-form JSON, so show whatever shape arrives as nested lists. */
function valueTree(value, depth = 0) {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (typeof value !== "object") return String(value);
  if (depth >= 6) return JSON.stringify(value);
  const items = Array.isArray(value)
    ? value.map((v) => h("li", {}, valueTree(v, depth + 1)))
    : Object.entries(value).map(([k, v]) => h("li", {}, h("span", { class: "muted" }, `${label(k)}: `), valueTree(v, depth + 1)));
  return items.length ? h("ul", { class: "tree small" }, items) : "none";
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
