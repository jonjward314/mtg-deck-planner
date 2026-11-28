import { test } from "node:test";
import assert from "node:assert/strict";
import { hyperPmf, hyperAtLeast, cardsSeen } from "../src/odds.js";
import { parseDecklist } from "../src/decklist.js";
import { parseCardPool, parseCsv } from "../src/poolparse.js";
import { nameKey } from "../src/util.js";
import { verifyAccessJwt, authenticate, _resetKeyCache } from "../src/access.js";

test("hypergeometric matches known values", () => {
  // 37 lands in 99, 7 cards: P(exactly 3) = C(37,3)·C(62,4)/C(99,7) = 4334455650/14887031544.
  assert.ok(Math.abs(hyperPmf(99, 37, 7, 3) - 4334455650 / 14887031544) < 1e-9);
  let sum = 0;
  for (let k = 0; k <= 7; k++) sum += hyperPmf(99, 37, 7, k);
  assert.ok(Math.abs(sum - 1) < 1e-9);
  assert.equal(hyperAtLeast(10, 10, 3, 3), 1);
  assert.equal(cardsSeen(3), 10);
  assert.equal(cardsSeen(3, true), 9);
});

test("nameKey normalizes accents, quotes, dashes and split separators", () => {
  assert.equal(nameKey("Lim-Dûl’s Vault"), "lim-dul's vault");
  assert.equal(nameKey("Fire/Ice"), "fire // ice");
  assert.equal(nameKey("  Fire  //  Ice "), "fire // ice");
});

test("decklist parser: sections, commander marker, printings, foil, tokens skipped", () => {
  const { entries, report } = parseDecklist(
    "Commander\n1 Vexa, Test Tyrant (TST) 1\n\nDeck\n1x Island (TST) 2 *F*\n2 Swamp\nSideboard\n1 Burn Bolt\nTokens\n1 Treasure\n1 Kefka, Court Mage (FIN) 231 <- Commander\n",
  );
  const byName = Object.fromEntries(entries.map((e) => [e.name, e]));
  assert.equal(byName["Vexa, Test Tyrant"]!.zone, "commander");
  assert.equal(byName["Island"]!.set, "TST");
  assert.equal(byName["Island"]!.number, "2");
  assert.equal(byName["Swamp"]!.quantity, 2);
  assert.equal(byName["Burn Bolt"]!.zone, "maybe");
  assert.equal(byName["Treasure"], undefined);
  assert.ok(report.length > 0);
});

test("CSV parser handles quotes, commas and newlines in fields", () => {
  const rows = parseCsv('a,b\n"x, y","say ""hi""\nthere"\n');
  assert.deepEqual(rows, [["a", "b"], ["x, y", 'say "hi"\nthere']]);
});

test("pool parser detects Moxfield CSV and falls back to plain text", () => {
  const mox = parseCardPool('"Count","Tradelist Count","Name","Edition","Condition","Language","Foil","Tags","Last Modified","Collector Number"\n"2","0","Island","tst","Near Mint","English","","","2026-01-01","2"\n');
  assert.match(mox.format, /moxfield/);
  assert.equal(mox.rows[0]!.qty, 2);
  assert.equal(mox.rows[0]!.set?.toLowerCase(), "tst");
  const txt = parseCardPool("3 Island\n1 Burn Bolt");
  assert.equal(txt.format, "text");
  assert.equal(txt.rows.length, 2);
});

// ---- Access JWT verification against a locally generated key.
let kp: CryptoKeyPair | null = null;
async function makeToken(claims: Record<string, unknown>, kid = "k1") {
  kp ??= (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = { ...((await crypto.subtle.exportKey("jwk", kp.publicKey)) as JsonWebKey), kid };
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const body = `${enc({ alg: "RS256", kid })}.${enc(claims)}`;
  const sig = Buffer.from(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", kp.privateKey, new TextEncoder().encode(body))).toString("base64url");
  return { token: `${body}.${sig}`, jwk };
}

test("Access JWT: valid token passes; wrong aud, expired, tampered and missing fail closed", async () => {
  const env = { ACCESS_AUD: "aud123", ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com" };
  const now = Math.floor(Date.now() / 1000);
  const good = await makeToken({ aud: ["aud123"], iss: env.ACCESS_TEAM_DOMAIN, exp: now + 600, email: "owner@example.com", sub: "u1" });
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ keys: [good.jwk] }))) as typeof fetch;
  try {
    _resetKeyCache();
    assert.equal((await verifyAccessJwt(good.token, env)).email, "owner@example.com");
    const wrongAud = await makeToken({ aud: "other", iss: env.ACCESS_TEAM_DOMAIN, exp: now + 600, email: "a@b" });
    await assert.rejects(verifyAccessJwt(wrongAud.token, env), /different application/);
    const parts = good.token.split(".");
    const tampered = `${parts[0]}.${Buffer.from(JSON.stringify({ aud: ["aud123"], iss: env.ACCESS_TEAM_DOMAIN, exp: now + 600, email: "evil@x" })).toString("base64url")}.${parts[2]}`;
    await assert.rejects(verifyAccessJwt(tampered, env), /Bad signature/);
    await assert.rejects(verifyAccessJwt(good.token, env, (now + 10_000) * 1000), /expired/);

    const req = (h: Record<string, string>, host = "https://mtg.example.com/api/me") => new Request(host, { headers: h });
    const fullEnv = { ...env, DB: {} as D1Database, ASSETS: {} as Fetcher };
    assert.equal((await authenticate(req({ "Cf-Access-Jwt-Assertion": good.token }), fullEnv))?.email, "owner@example.com");
    assert.equal(await authenticate(req({}), fullEnv), null);
    assert.equal(await authenticate(req({}), { ...fullEnv, DEV_BYPASS_ACCESS: "1" }), null, "bypass only on localhost");
    assert.equal((await authenticate(req({}, "http://localhost:8787/api/me"), { ...fullEnv, DEV_BYPASS_ACCESS: "1" }))?.email, "dev@localhost");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("weekly refresh (--upsert) updates the catalog in place without emptying it", async () => {
  const { execFileSync } = await import("node:child_process");
  const { readFileSync, readdirSync } = await import("node:fs");
  const { dirname, join } = await import("node:path");
  const { buildTestDb } = await import("./helpers.js");
  const { db, outDir } = buildTestDb();
  db.exec("PRAGMA foreign_keys = ON");
  const count = (t: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
  const before = Object.fromEntries(["cards", "cards_fts", "printings", "card_names", "combos", "combo_cards", "rules", "rules_fts", "rulings"].map((t) => [t, count(t)]));
  const dir = dirname(outDir);
  const upDir = join(dir, "up");
  const root = new URL("..", import.meta.url).pathname;
  execFileSync(process.execPath, ["--import", "tsx", join(root, "tools/build-catalog.ts"), "--oracle", join(dir, "oracle.jsonl"), "--default", join(dir, "default.json"), "--spellbook", join(dir, "variants.jsonl"), "--rules", join(dir, "rules.txt"), "--rulings", join(dir, "rulings.json"), "--out", upDir, "--upsert"], { cwd: root, stdio: "pipe" });
  const reset = readFileSync(join(upDir, "000_reset.sql"), "utf8");
  assert.doesNotMatch(reset, /DELETE/);
  for (const f of readdirSync(upDir).filter((x) => x.endsWith(".sql")).sort()) db.exec(readFileSync(join(upDir, f), "utf8"));
  for (const [t, n] of Object.entries(before)) assert.equal(count(t), n, `${t} count changed after upsert`);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM catalog_snapshots WHERE is_current = 1").get() as { n: number }).n, 1);
});

test("Spellbook's official bulk shape streams without loading the file as one string", async () => {
  const { execFileSync } = await import("node:child_process");
  const { readFileSync, readdirSync, writeFileSync } = await import("node:fs");
  const { gzipSync } = await import("node:zlib");
  const { dirname, join } = await import("node:path");
  const { buildTestDb, byName } = await import("./helpers.js");
  const { db, outDir } = buildTestDb();
  const dir = dirname(outDir);
  const a = byName("Loop Engine");
  const b = byName("Loop Partner");
  const variant = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    status: "OK",
    identity: "UB",
    uses: [{ card: { name: a.name, oracleId: a.oracle_id }, quantity: 1, zoneLocations: ["B"] }, { card: { name: b.name, oracleId: b.oracle_id }, quantity: 1, zoneLocations: ["B"] }],
    requires: [{ template: { name: "A {tricky} \"template\" ]}" }, quantity: 1 }],
    produces: [{ feature: { name: "Infinite mana" } }],
    description: 'Step 1: "quote" {brace} [bracket] \\ backslash',
    legalities: { commander: true },
    ...extra,
  });
  const body = { timestamp: "2026-11-28", aliases: [{ id: "x", variant: "y" }], variants: [variant("9-1"), variant("9-2", { status: "NR" }), variant("9-3", { legalities: { commander: false } }), variant("9-4")] };
  writeFileSync(join(dir, "variants.json.gz"), gzipSync(JSON.stringify(body)));
  const sbDir = join(dir, "sb");
  const root = new URL("..", import.meta.url).pathname;
  execFileSync(process.execPath, ["--import", "tsx", join(root, "tools/build-catalog.ts"), "--oracle", join(dir, "oracle.jsonl"), "--default", join(dir, "default.json"), "--spellbook", join(dir, "variants.json.gz"), "--out", sbDir], { cwd: root, stdio: "pipe" });
  for (const f of readdirSync(sbDir).filter((x) => x.endsWith(".sql")).sort()) db.exec(readFileSync(join(sbDir, f), "utf8"));
  const ids = (db.prepare("SELECT id FROM combos ORDER BY id").all() as { id: string }[]).map((r) => r.id);
  assert.deepEqual(ids, ["9-1", "9-4"], "aliases are ignored; non-OK and non-Commander variants are skipped");
  const row = db.prepare("SELECT requires, steps FROM combos WHERE id = '9-1'").get() as { requires: string; steps: string };
  assert.match(row.requires, /tricky/);
  assert.match(row.steps, /backslash/);
});
