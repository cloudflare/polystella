import type { Identity, JobFiles } from "./server/ports.js";
import type { SqlDatabase, SqlRow } from "./server/sql.js";

// Structural types, so the package doesn't depend on @cloudflare/workers-types.
interface D1Answer {
  results: unknown[];
  meta?: { size_after?: number };
}
interface D1Statement {
  bind(...values: unknown[]): D1Statement;
  all(): Promise<D1Answer>;
}
interface D1Like {
  prepare(sql: string): D1Statement;
  batch(statements: D1Statement[]): Promise<D1Answer[]>;
}
interface R2Like {
  put(key: string, value: string, options?: { httpMetadata?: { contentType?: string } }): Promise<unknown>;
  get(key: string): Promise<{ text(): Promise<string> } | null>;
  delete(keys: string[]): Promise<void>;
  list(options: { prefix: string }): Promise<{ objects: { key: string }[] }>;
}

/** A D1 binding. D1 runs a batch as one transaction. */
export function d1(db: D1Like): SqlDatabase {
  // D1 sends the size with every answer and refuses the PRAGMAs that would tell it.
  let usedBytes: number | undefined;
  const keepSize = (answer: D1Answer | undefined): void => {
    usedBytes = answer?.meta?.size_after ?? usedBytes;
  };
  return {
    async all(sql, params = []) {
      const answer = await db
        .prepare(sql)
        .bind(...params)
        .all();
      keepSize(answer);
      return answer.results as SqlRow[];
    },
    async batch(statements) {
      if (statements.length === 0) return [];
      const answers = await db.batch(statements.map((s) => db.prepare(s.sql).bind(...(s.params ?? []))));
      keepSize(answers.at(-1));
      return answers.map(({ results }) => results as SqlRow[]);
    },
    usedBytes: () => usedBytes,
  };
}

/** An R2 bucket binding. */
export const r2 = (bucket: R2Like): JobFiles => ({
  async put(key, body) {
    await bucket.put(key, body, { httpMetadata: { contentType: "application/json" } });
  },
  async get(key) {
    return (await bucket.get(key))?.text() ?? null;
  },
  async deleteFolder(folder) {
    // One list has at most the 1,000 files that one delete takes.
    for (;;) {
      const { objects } = await bucket.list({ prefix: `${folder}/` });
      if (objects.length === 0) return;
      await bucket.delete(objects.map(({ key }) => key));
    }
  },
});

export interface AccessOptions {
  /** Your Zero Trust team domain, e.g. "example.cloudflareaccess.com". */
  teamDomain: string;
  /** The Access application's AUD tag, or several when separate applications cover people and machine paths. */
  audience: string | string[];
}

function base64UrlBytes(s: string): Uint8Array<ArrayBuffer> | null {
  try {
    return Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

function decodePart(part: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(base64UrlBytes(part) ?? new Uint8Array()));
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const KEY_REFRESH_MS = 60_000;
// Access service token Client IDs look like this; checking the shape keeps other certificate names from passing as one.
const CLIENT_ID = /^[0-9a-f]{32}\.access$/;

/**
 * Verifies the Cloudflare Access JWT on each request with Web Crypto. A person's token gives their email; a service
 * token's gives a machine identity, its Client ID, which an admin links to a service account.
 */
export function access(options: AccessOptions): Identity {
  const issuer = `https://${options.teamDomain}`;
  // A blank AUD tag, such as an unset variable, must not match a token with an empty aud.
  const accepted = new Set([options.audience].flat().filter((aud) => aud !== ""));
  let keys: Promise<Map<string, CryptoKey>> | undefined;
  let fetchedAt = 0;

  async function loadKeys(): Promise<Map<string, CryptoKey>> {
    fetchedAt = Date.now();
    // Machine paths run this for anonymous callers too, so a slow key endpoint can't hold requests open.
    const response = await fetch(`${issuer}/cdn-cgi/access/certs`, { signal: AbortSignal.timeout(5_000) });
    if (!response.ok) throw new Error(`Couldn't load Access signing keys: HTTP ${response.status}`);
    const body = (await response.json()) as { keys?: (JsonWebKey & { kid?: string })[] };
    // Skip keys Web Crypto can't import (other algorithms), so one odd key doesn't lock everyone out.
    const entries = await Promise.allSettled(
      (body.keys ?? []).map(async (jwk) => {
        const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
        return [jwk.kid ?? "", key] as const;
      }),
    );
    return new Map(entries.flatMap((e) => (e.status === "fulfilled" ? [e.value] : [])));
  }

  async function keyFor(kid: string): Promise<CryptoKey | undefined> {
    const current = (keys ??= loadKeys().catch((error: unknown) => {
      keys = undefined;
      throw error;
    }));
    const key = (await current).get(kid);
    // Access rotates keys; refetch for an unknown kid, but at most once a minute.
    if (key || Date.now() - fetchedAt < KEY_REFRESH_MS) return key;
    // If the refetch fails, keep the keys we had; the next unknown kid retries after the throttle.
    keys = loadKeys().catch(() => current);
    return (await keys).get(kid);
  }

  return async (request) => {
    const [header, payload, signature] = request.headers.get("cf-access-jwt-assertion")?.split(".") ?? [];
    if (!header || !payload || !signature) return null;
    const head = decodePart(header);
    if (head?.alg !== "RS256" || typeof head.kid !== "string") return null;
    const key = await keyFor(head.kid);
    const signatureBytes = base64UrlBytes(signature);
    if (!key || !signatureBytes) return null;
    const data = new TextEncoder().encode(`${header}.${payload}`);
    if (!(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signatureBytes, data))) return null;
    const claims = decodePart(payload);
    const audiences: unknown[] = Array.isArray(claims?.aud) ? claims.aud : [claims?.aud];
    const now = Date.now();
    const valid =
      claims?.iss === issuer &&
      audiences.some((aud) => typeof aud === "string" && accepted.has(aud)) &&
      typeof claims.exp === "number" &&
      claims.exp * 1000 > now &&
      (claims.nbf === undefined || (typeof claims.nbf === "number" && claims.nbf * 1000 <= now));
    if (!valid) return null;
    if (typeof claims.email === "string" && claims.email !== "") return { email: claims.email };
    // Access signs a service token's JWT with an empty sub and the token's Client ID as common_name.
    return claims.sub === "" && typeof claims.common_name === "string" && CLIENT_ID.test(claims.common_name)
      ? { machine: claims.common_name }
      : null;
  };
}
