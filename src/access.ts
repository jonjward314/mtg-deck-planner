// Cloudflare Access JWT check. Access already blocks unauthenticated traffic at the edge;
// this is the origin-side check so a misconfigured route or a direct workers.dev hit can't
// reach the data. Fails closed.

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  ACCESS_AUD: string;
  ACCESS_TEAM_DOMAIN: string; // e.g. "https://yourteam.cloudflareaccess.com"
  /** Local development only: "1" skips the check when the request host is localhost. */
  DEV_BYPASS_ACCESS?: string;
}

export interface Identity {
  email: string;
  sub: string;
}

interface Jwk extends JsonWebKey {
  kid: string;
}

let keyCache: { at: number; teamDomain: string; keys: Map<string, CryptoKey> } | null = null;
const KEY_TTL_MS = 10 * 60 * 1000;

function b64urlToBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function teamOrigin(teamDomain: string): string {
  const t = teamDomain.trim().replace(/\/+$/, "");
  return t.startsWith("https://") ? t : `https://${t}`;
}

async function signingKeys(teamDomain: string, forceRefresh = false): Promise<Map<string, CryptoKey>> {
  if (!forceRefresh && keyCache && keyCache.teamDomain === teamDomain && Date.now() - keyCache.at < KEY_TTL_MS) return keyCache.keys;
  const res = await fetch(`${teamOrigin(teamDomain)}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error(`Access certs fetch failed: ${res.status}`);
  const body = (await res.json()) as { keys?: Jwk[] };
  const keys = new Map<string, CryptoKey>();
  for (const jwk of body.keys ?? []) {
    if (jwk.kty !== "RSA") continue;
    keys.set(jwk.kid, await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]));
  }
  keyCache = { at: Date.now(), teamDomain, keys };
  return keys;
}

export class AuthError extends Error {}

/** Verify a Cloudflare Access JWT and return who it is. Throws AuthError if anything is off. */
export async function verifyAccessJwt(token: string, env: Pick<Env, "ACCESS_AUD" | "ACCESS_TEAM_DOMAIN">, now = Date.now()): Promise<Identity> {
  if (!env.ACCESS_AUD || !env.ACCESS_TEAM_DOMAIN) throw new AuthError("Access is not configured on this Worker.");
  const parts = token.split(".");
  if (parts.length !== 3) throw new AuthError("Malformed token.");
  const [h, p, s] = parts as [string, string, string];
  let header: { alg?: string; kid?: string };
  let payload: { aud?: string | string[]; iss?: string; exp?: number; nbf?: number; email?: string; sub?: string; common_name?: string };
  try {
    header = JSON.parse(new TextDecoder().decode(b64urlToBytes(h)));
    payload = JSON.parse(new TextDecoder().decode(b64urlToBytes(p)));
  } catch {
    throw new AuthError("Malformed token.");
  }
  if (header.alg !== "RS256" || !header.kid) throw new AuthError("Unexpected token algorithm.");
  let keys = await signingKeys(env.ACCESS_TEAM_DOMAIN);
  if (!keys.has(header.kid)) keys = await signingKeys(env.ACCESS_TEAM_DOMAIN, true);
  const key = keys.get(header.kid);
  if (!key) throw new AuthError("Unknown signing key.");
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64urlToBytes(s), new TextEncoder().encode(`${h}.${p}`));
  if (!ok) throw new AuthError("Bad signature.");
  const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!auds.includes(env.ACCESS_AUD)) throw new AuthError("Token is for a different application.");
  if (payload.iss !== teamOrigin(env.ACCESS_TEAM_DOMAIN)) throw new AuthError("Token issuer mismatch.");
  const sec = Math.floor(now / 1000);
  if (typeof payload.exp !== "number" || payload.exp < sec - 30) throw new AuthError("Token expired.");
  if (typeof payload.nbf === "number" && payload.nbf > sec + 30) throw new AuthError("Token not yet valid.");
  const email = payload.email ?? payload.common_name ?? "";
  if (!email) throw new AuthError("Token has no identity.");
  return { email, sub: payload.sub ?? email };
}

/** Who is calling, or null if the request must be refused. */
export async function authenticate(request: Request, env: Env): Promise<Identity | null> {
  const url = new URL(request.url);
  if (env.DEV_BYPASS_ACCESS === "1" && (url.hostname === "localhost" || url.hostname === "127.0.0.1")) return { email: "dev@localhost", sub: "dev" };
  const token = request.headers.get("Cf-Access-Jwt-Assertion") ?? cookie(request, "CF_Authorization");
  if (!token) return null;
  try {
    return await verifyAccessJwt(token, env);
  } catch (e) {
    if (e instanceof AuthError) return null;
    console.error("access check failed", e);
    return null;
  }
}

function cookie(request: Request, name: string): string | null {
  const raw = request.headers.get("cookie") ?? "";
  for (const part of raw.split(/;\s*/)) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i) === name) return decodeURIComponent(part.slice(i + 1));
  }
  return null;
}

/** Test hook. */
export function _resetKeyCache() {
  keyCache = null;
}
