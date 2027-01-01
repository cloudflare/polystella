import { decodePKIXECDSASignature, decodeSEC1PublicKey, p256, verifyECDSASignature } from "@oslojs/crypto/ecdsa";
import { RSAPublicKey, decodePKIXRSAPublicKey, sha256ObjectIdentifier, verifyRSASSAPKCS1v15Signature } from "@oslojs/crypto/rsa";
import { sha256 as sha256Bytes } from "@oslojs/crypto/sha2";
import { decodeBase64urlIgnorePadding, encodeBase64urlNoPadding } from "@oslojs/encoding";
import {
  COSEKeyType,
  type COSEPublicKey,
  type ClientData,
  ClientDataType,
  coseAlgorithmES256,
  coseAlgorithmRS256,
  coseEllipticCurveP256,
  createAssertionSignatureMessage,
  parseAttestationObject,
  parseAuthenticatorData,
  parseClientDataJSON,
} from "@oslojs/webauthn";

import type { ActivityEvent, Person } from "../model.js";
import { json, newToken, sha256 } from "./http.js";
import { type Asked, type AskedByPerson, type Route, defineRoute } from "./operations/operation.js";
import { HttpError, object, string } from "./parse.js";
import type { Identity } from "./ports.js";
import { refusal } from "./refusals.js";
import type { SqlDatabase, SqlStatement, SqlValue } from "./sql.js";
import { insertEvent } from "./store.js";

export interface PasskeyOptions {
  /** The address people open, such as "https://glossary.example.com". Passkeys only work there. */
  origin: string;
  /** Shown in the browser's passkey prompt. Defaults to "Constellation". */
  name?: string | undefined;
}

/** Constellation's own sign-in, for the `identity` option of `createConstellation`. */
export interface PasskeySignIn {
  readonly kind: "passkeys";
  readonly origin: string;
  readonly name: string;
}

/** Signs people in with passkeys, without an external sign-in service. People join through sign-in links made in the app. */
export function passkeys(options: PasskeyOptions): PasskeySignIn {
  const url = new URL(options.origin);
  // Browsers only offer passkeys on HTTPS or localhost; anything else would start fine and then refuse every sign-in.
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) {
    throw new Error(`passkeys() needs an https origin (or http://localhost), not ${options.origin}`);
  }
  return { kind: "passkeys", origin: url.origin, name: options.name ?? "Constellation" };
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const SESSION_MS = 30 * DAY;
const LINK_MS = 7 * DAY;
const CHALLENGE_MS = 5 * MINUTE;
// Anyone can start a sign-in; the cap bounds the table without tracking callers. Counted per purpose, so a flood of
// sign-ins can't block setup or sign-in links, which need an admin email or a valid token to start.
const MAX_OPEN_CHALLENGES = 10_000;

const INVALID = "Couldn't verify this passkey. Try again.";
const LINK_GONE = "This sign-in link has expired or was already used. Ask an admin for a new one.";
const RECOVERY_GONE =
  "This recovery link has expired, was already used or was replaced by a newer one. Ask the server operator for a new one.";

const iso = (ms: number): string => new Date(ms).toISOString();
const secure = (config: PasskeySignIn): boolean => config.origin.startsWith("https:");
// __Host- makes browsers refuse the cookie from plain HTTP or a sibling subdomain; they reject it on http://localhost.
const cookieName = (config: PasskeySignIn): string => (secure(config) ? "__Host-constellation-session" : "constellation-session");

function sessionToken(config: PasskeySignIn, request: Request): string | undefined {
  const name = cookieName(config);
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    // HTTP allows only spaces and tabs around a cookie. The lookbehind keeps the match linear.
    const [key, value] = part.replace(/^[ \t]+|(?<![ \t])[ \t]+$/g, "").split("=", 2);
    if (key === name && value) return value;
  }
  return undefined;
}

const sessionCookie = (config: PasskeySignIn, value: string, maxAgeSeconds: number): string =>
  `${cookieName(config)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure(config) ? "; Secure" : ""}`;

/** Reads the session cookie that a passkey sign-in set. */
export function sessionIdentity(db: SqlDatabase, config: PasskeySignIn): Identity {
  return async (request) => {
    const token = sessionToken(config, request);
    if (!token) return null;
    const [row] = await db.all("SELECT email FROM sessions WHERE hash = ? AND expires_at > ?", [await sha256(token), iso(Date.now())]);
    return row ? { email: String(row.email) } : null;
  };
}

export interface AuthDeps {
  db: SqlDatabase;
  config: PasskeySignIn;
  admins: Set<string>;
  event(me: Person, type: ActivityEvent["type"], title: string): SqlStatement;
  /** Runs a write and answers as every write does, with the overview. */
  written(me: Person, write: () => Promise<Record<string, unknown>>): Promise<Response>;
  commit(statements: SqlStatement[]): Promise<void>;
}

const emailOf = (value: unknown): string => {
  const email = string(value, "email", 320).trim().toLowerCase();
  if (!email.includes("@")) throw new HttpError(400, "email must be an email address");
  return email;
};

const bytes = (value: unknown, at: string): Uint8Array => {
  try {
    return decodeBase64urlIgnorePadding(string(value, at, 100_000));
  } catch (error) {
    throw error instanceof HttpError ? error : new HttpError(400, `${at} must be base64url`);
  }
};

const text = (value: SqlValue | undefined): string | null => (value === null || value === undefined ? null : String(value));

function clientDataOf(encoded: Uint8Array, type: ClientDataType, config: PasskeySignIn): ClientData {
  let data: ClientData;
  try {
    data = parseClientDataJSON(encoded);
  } catch {
    throw new HttpError(400, INVALID);
  }
  if (data.type !== type || data.crossOrigin === true) throw new HttpError(400, INVALID);
  if (data.origin !== config.origin) throw new HttpError(400, `Passkeys only work at ${config.origin}. Open Constellation there.`);
  return data;
}

/** Both coordinates left-padded to 32 bytes; @oslojs/crypto 1.0.1's own encoder drops a leading zero of y, which corrupts the key. */
function sec1Uncompressed(x: bigint, y: bigint): Uint8Array {
  const bytes = new Uint8Array(65);
  bytes[0] = 0x04;
  for (let i = 0; i < 32; i++) {
    bytes[32 - i] = Number((x >> BigInt(i * 8)) & 0xffn);
    bytes[64 - i] = Number((y >> BigInt(i * 8)) & 0xffn);
  }
  return bytes;
}

/** Stores keys as SEC1 (ES256) or PKIX (RS256), the forms the verifiers below decode. */
function storedKey(key: COSEPublicKey): { algorithm: number; publicKey: string } {
  try {
    const algorithm = key.algorithm();
    if (algorithm === coseAlgorithmES256 && key.type() === COSEKeyType.EC2) {
      const ec2 = key.ec2();
      if (ec2.curve === coseEllipticCurveP256) {
        return { algorithm, publicKey: encodeBase64urlNoPadding(sec1Uncompressed(ec2.x, ec2.y)) };
      }
    }
    if (algorithm === coseAlgorithmRS256 && key.type() === COSEKeyType.RSA) {
      const rsa = key.rsa();
      return { algorithm, publicKey: encodeBase64urlNoPadding(new RSAPublicKey(rsa.n, rsa.e).encodePKIX()) };
    }
  } catch {
    // Falls through to the error below.
  }
  throw new HttpError(400, "This passkey uses a kind of key Constellation doesn't support. Try another device or password manager.");
}

function signatureValid(algorithm: number, publicKey: string, hash: Uint8Array, signature: Uint8Array): boolean {
  try {
    const key = decodeBase64urlIgnorePadding(publicKey);
    if (algorithm === coseAlgorithmES256)
      return verifyECDSASignature(decodeSEC1PublicKey(p256, key), hash, decodePKIXECDSASignature(signature));
    if (algorithm === coseAlgorithmRS256)
      return verifyRSASSAPKCS1v15Signature(decodePKIXRSAPublicKey(key), sha256ObjectIdentifier, hash, signature);
  } catch {
    // A malformed key or signature is just an invalid one.
  }
  return false;
}

async function startChallenge(db: SqlDatabase, purpose: string, email: string | null, name: string | null, link: string | null) {
  const now = Date.now();
  const [open] = await db.all("SELECT COUNT(*) AS n FROM challenges WHERE purpose = ? AND expires_at > ?", [purpose, iso(now)]);
  if (Number(open?.n ?? 0) >= MAX_OPEN_CHALLENGES) throw new HttpError(429, "Too many sign-ins at once. Try again in a few minutes.");
  const challenge = newToken();
  await db.batch([
    { sql: "DELETE FROM challenges WHERE expires_at <= ?", params: [iso(now)] },
    {
      sql: "INSERT INTO challenges (challenge, purpose, email, name, link, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
      params: [challenge, purpose, email, name, link, iso(now + CHALLENGE_MS)],
    },
  ]);
  return challenge;
}

/** Deletes and returns a challenge in one statement, so it works once even when two requests race. */
async function takeChallenge(db: SqlDatabase, challenge: Uint8Array, purpose: string) {
  const [row] = await db.all("DELETE FROM challenges WHERE challenge = ? AND expires_at > ? RETURNING purpose, email, name, link", [
    encodeBase64urlNoPadding(challenge),
    iso(Date.now()),
  ]);
  if (row?.purpose !== purpose) throw new HttpError(400, "This sign-in took too long or was already used. Try again.");
  return { email: text(row.email) ?? "", name: text(row.name), link: text(row.link) };
}

async function startSession(db: SqlDatabase, config: PasskeySignIn, email: string, passkeyId: string): Promise<Response> {
  const token = newToken();
  const now = Date.now();
  const hash = await sha256(token);
  // Only while the passkey just used still exists, so access removed or recovered mid-sign-in can't leave a session behind.
  await db.batch([
    { sql: "DELETE FROM sessions WHERE expires_at <= ?", params: [iso(now)] },
    {
      sql: "INSERT INTO sessions (hash, email, expires_at) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM passkeys WHERE id = ? AND email = ?)",
      params: [hash, email, iso(now + SESSION_MS), passkeyId, email],
    },
  ]);
  if ((await db.all("SELECT 1 FROM sessions WHERE hash = ?", [hash])).length === 0) throw new HttpError(401, "Your access was removed");
  return json({ ok: true }, 200, { "set-cookie": sessionCookie(config, token, SESSION_MS / 1000) });
}

const anyPasskey = async (db: SqlDatabase): Promise<boolean> => (await db.all("SELECT 1 FROM passkeys LIMIT 1")).length > 0;

/** The routes of first setup, sign-in links, passkey sign-in and sign-out. Without passkeys, the app has none of them. */
export function authRoutes({ db, config, admins, event, written, commit }: AuthDeps): Route[] {
  const rpId = new URL(config.origin).hostname;

  async function startRegistration({ body }: Asked): Promise<Response> {
    let purpose: "setup" | "link" | "recover";
    let email: string;
    let name: string | null = null;
    let link: string | null = null;
    if (body.recovery !== undefined) {
      if (body.token !== undefined) throw new HttpError(400, "Send a sign-in link or a recovery link, not both");
      link = await sha256(string(body.recovery, "recovery", 200));
      const [row] = await db.all("SELECT email FROM recovery_links WHERE hash = ? AND expires_at > ?", [link, iso(Date.now())]);
      if (!row || !admins.has(String(row.email))) throw new HttpError(400, RECOVERY_GONE);
      purpose = "recover";
      email = String(row.email);
    } else if (body.token !== undefined) {
      link = await sha256(string(body.token, "token", 200));
      const [row] = await db.all("SELECT email FROM sign_in_links WHERE hash = ? AND expires_at > ?", [link, iso(Date.now())]);
      if (!row) throw new HttpError(400, LINK_GONE);
      purpose = "link";
      email = String(row.email);
    } else {
      purpose = "setup";
      email = emailOf(body.email);
      name = string(body.name ?? "", "name", 200).trim() || null;
      if (await anyPasskey(db)) throw new HttpError(409, "Constellation is already set up. Sign in instead.");
      if (!admins.has(email)) throw new HttpError(403, "Use the email of one of the admins set on the server");
    }
    const challenge = await startChallenge(db, purpose, email, name, link);
    // A recovery replaces the old passkeys, so the device may make a new one even where an old one lives.
    const existing = purpose === "recover" ? [] : await db.all("SELECT id FROM passkeys WHERE email = ?", [email]);
    return json({
      options: {
        challenge,
        rp: { name: config.name, id: rpId },
        // A stable handle per person, so a second passkey on the same device replaces the first instead of piling up.
        user: { id: encodeBase64urlNoPadding(sha256Bytes(new TextEncoder().encode(email))), name: email, displayName: name ?? email },
        pubKeyCredParams: [
          { type: "public-key", alg: coseAlgorithmES256 },
          { type: "public-key", alg: coseAlgorithmRS256 },
        ],
        timeout: 120_000,
        attestation: "none",
        authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "preferred" },
        excludeCredentials: existing.map((row) => ({ type: "public-key", id: String(row.id) })),
      },
    });
  }

  async function register({ body }: Asked): Promise<Response> {
    const credential = object(body.credential, "credential");
    const response = object(credential.response, "credential.response");
    const clientDataJSON = bytes(response.clientDataJSON, "credential.response.clientDataJSON");
    const clientData = clientDataOf(clientDataJSON, ClientDataType.Create, config);
    const recovery = body.recovery === undefined ? null : await sha256(string(body.recovery, "recovery", 200));
    const link = body.token === undefined ? null : await sha256(string(body.token, "token", 200));
    if (recovery && link) throw new HttpError(400, "Send a sign-in link or a recovery link, not both");
    const pending = await takeChallenge(db, clientData.challenge, recovery ? "recover" : link ? "link" : "setup");
    if (pending.link !== (recovery ?? link)) throw new HttpError(400, INVALID);

    let auth;
    try {
      auth = parseAttestationObject(bytes(response.attestationObject, "credential.response.attestationObject")).authenticatorData;
    } catch (error) {
      throw error instanceof HttpError ? error : new HttpError(400, INVALID);
    }
    if (!auth.verifyRelyingPartyIdHash(rpId) || !auth.userPresent || !auth.credential) throw new HttpError(400, INVALID);
    const id = encodeBase64urlNoPadding(auth.credential.id);
    if (id !== credential.id) throw new HttpError(400, INVALID);
    const { algorithm, publicKey } = storedKey(auth.credential.publicKey);
    const email = pending.email;
    const name = (body.name === undefined ? "" : string(body.name, "name", 200).trim()) || pending.name;
    const now = iso(Date.now());
    if (recovery && !admins.has(email)) throw new HttpError(400, RECOVERY_GONE);
    // Checked first, so "this passkey exists now" below can only mean this request added it.
    if ((await db.all("SELECT 1 FROM passkeys WHERE id = ?", [id])).length > 0) {
      throw new HttpError(409, "This passkey is already registered. Sign in with it instead.");
    }
    // The guard re-checks inside the write, so two people finishing setup, or one link used twice, can't both win.
    const guard = recovery
      ? { sql: "EXISTS (SELECT 1 FROM recovery_links WHERE hash = ? AND email = ? AND expires_at > ?)", params: [recovery, email, now] }
      : link
        ? { sql: "EXISTS (SELECT 1 FROM sign_in_links WHERE hash = ? AND expires_at > ?)", params: [link, now] }
        : { sql: "NOT EXISTS (SELECT 1 FROM passkeys)", params: [] };
    const added = { sql: "EXISTS (SELECT 1 FROM passkeys WHERE id = ? AND email = ?)", params: [id, email] };
    const [known] = recovery ? await db.all("SELECT name FROM people WHERE email = ?", [email]) : [];
    // Old access goes only in the same write that adds the new passkey, so a failed recovery changes nothing. Each step
    // re-checks the link too, so a passkey with this id added by someone else can't set it off; the link goes last.
    const recovered = { sql: `${guard.sql} AND ${added.sql}`, params: [...guard.params, ...added.params] };
    const replaceOldAccess: SqlStatement[] = [
      { sql: `DELETE FROM passkeys WHERE email = ? AND id <> ? AND ${recovered.sql}`, params: [email, id, ...recovered.params] },
      { sql: `DELETE FROM sessions WHERE email = ? AND ${recovered.sql}`, params: [email, ...recovered.params] },
      { sql: `DELETE FROM sign_in_links WHERE email = ? AND ${recovered.sql}`, params: [email, ...recovered.params] },
      insertEvent(
        {
          id: crypto.randomUUID(),
          at: now,
          by: email,
          type: "people",
          title: `${name ?? text(known?.name) ?? email} recovered access with a recovery link`,
          detail: "Their earlier passkeys, sessions and sign-in links no longer work.",
          requestId: null,
          credential: null,
        },
        recovered,
      ),
      { sql: `DELETE FROM recovery_links WHERE email = ? AND ${recovered.sql}`, params: [email, ...recovered.params] },
    ];
    try {
      await db.batch([
        {
          sql: `INSERT INTO passkeys (id, email, public_key, algorithm, counter, created_at) SELECT ?, ?, ?, ?, ?, ? WHERE ${guard.sql}`,
          params: [id, email, publicKey, algorithm, auth.signatureCounter, now, ...guard.params],
        },
        ...(link ? [{ sql: "DELETE FROM sign_in_links WHERE hash = ?", params: [link] }] : []),
        ...(recovery ? replaceOldAccess : []),
        {
          sql: `INSERT INTO people (email, name, grants) SELECT ?, ?, '[]' WHERE EXISTS (SELECT 1 FROM passkeys WHERE id = ? AND email = ?)
                ON CONFLICT(email) DO ${name ? "UPDATE SET name = excluded.name" : "NOTHING"}`,
          params: [email, name ?? email, id, email],
        },
      ]);
    } catch (error) {
      if (String(error).includes("UNIQUE")) throw new HttpError(409, "This passkey is already registered. Sign in with it instead.");
      throw error;
    }
    const [stored] = await db.all("SELECT email FROM passkeys WHERE id = ?", [id]);
    if (stored?.email !== email) {
      if (recovery) throw new HttpError(400, RECOVERY_GONE);
      throw link ? new HttpError(400, LINK_GONE) : new HttpError(409, "Someone else finished setting up first. Sign in instead.");
    }
    return startSession(db, config, email, id);
  }

  async function startSignIn(): Promise<Response> {
    const challenge = await startChallenge(db, "sign-in", null, null, null);
    return json({ options: { challenge, rpId, timeout: 120_000, userVerification: "preferred", allowCredentials: [] } });
  }

  async function signIn({ body }: Asked): Promise<Response> {
    const credential = object(body.credential, "credential");
    const response = object(credential.response, "credential.response");
    const clientDataJSON = bytes(response.clientDataJSON, "credential.response.clientDataJSON");
    const clientData = clientDataOf(clientDataJSON, ClientDataType.Get, config);
    await takeChallenge(db, clientData.challenge, "sign-in");
    const id = string(credential.id, "credential.id", 1000);
    const [row] = await db.all("SELECT email, public_key, algorithm, counter FROM passkeys WHERE id = ?", [id]);
    if (!row) throw new HttpError(401, "This passkey isn't registered here. Ask an admin for a sign-in link.");
    const authenticatorData = bytes(response.authenticatorData, "credential.response.authenticatorData");
    let auth;
    try {
      auth = parseAuthenticatorData(authenticatorData);
    } catch {
      throw new HttpError(401, INVALID);
    }
    const counter = Number(row.counter);
    // A counter that doesn't move forward means a cloned authenticator; synced passkeys always send 0.
    const replayed = (auth.signatureCounter !== 0 || counter !== 0) && auth.signatureCounter <= counter;
    const hash = sha256Bytes(createAssertionSignatureMessage(authenticatorData, clientDataJSON));
    const signature = bytes(response.signature, "credential.response.signature");
    if (
      !auth.verifyRelyingPartyIdHash(rpId) ||
      !auth.userPresent ||
      replayed ||
      !signatureValid(Number(row.algorithm), String(row.public_key), hash, signature)
    ) {
      throw new HttpError(401, INVALID);
    }
    await db.batch([
      {
        sql: "UPDATE passkeys SET counter = ?, used_at = ? WHERE id = ? AND counter <= ?",
        params: [auth.signatureCounter, iso(Date.now()), id, auth.signatureCounter],
      },
    ]);
    return startSession(db, config, String(row.email), id);
  }

  async function signOut({ request }: Asked): Promise<Response> {
    const token = sessionToken(config, request);
    if (token) await db.batch([{ sql: "DELETE FROM sessions WHERE hash = ?", params: [await sha256(token)] }]);
    return json({ ok: true }, 200, { "set-cookie": sessionCookie(config, "", 0) });
  }

  async function makeLink({ me, body }: AskedByPerson): Promise<Response> {
    const email = emailOf(body.email);
    if (email !== me.email && !admins.has(me.email)) throw refusal("ADMINS_ONLY", "Only admins can make sign-in links for other people");
    const token = newToken();
    const now = Date.now();
    await db.batch([
      { sql: "DELETE FROM sign_in_links WHERE expires_at <= ?", params: [iso(now)] },
      {
        sql: "INSERT INTO sign_in_links (hash, email, expires_at) VALUES (?, ?, ?)",
        params: [await sha256(token), email, iso(now + LINK_MS)],
      },
      // Listed right away, so admins can give an invited person publish rights before they first sign in.
      { sql: "INSERT INTO people (email, name, grants) VALUES (?, ?, '[]') ON CONFLICT(email) DO NOTHING", params: [email, email] },
      event(
        me,
        "people",
        email === me.email ? `${me.name} made a sign-in link for another device` : `${me.name} made a sign-in link for ${email}`,
      ),
    ]);
    // In the fragment, so the token never reaches server logs or Referer headers.
    return json({ url: `${config.origin}/#sign-in=${token}` });
  }

  async function removeAccess({ me, body }: AskedByPerson): Promise<Record<string, unknown>> {
    if (!admins.has(me.email)) throw refusal("ADMINS_ONLY", "Only admins can remove access");
    const email = emailOf(body.email);
    if (email === me.email) throw new HttpError(400, "You can't remove your own access");
    // Only while the remover still has a passkey: two admins removing each other at once must not empty the table,
    // which would open first-admin setup to anyone. Grants go too, so a later invite starts from nothing.
    const stillHere = "EXISTS (SELECT 1 FROM passkeys WHERE email = ?)";
    await commit([
      { sql: `DELETE FROM passkeys WHERE email = ? AND ${stillHere}`, params: [email, me.email] },
      { sql: `DELETE FROM sessions WHERE email = ? AND ${stillHere}`, params: [email, me.email] },
      { sql: `DELETE FROM sign_in_links WHERE email = ? AND ${stillHere}`, params: [email, me.email] },
      { sql: `DELETE FROM recovery_links WHERE email = ? AND ${stillHere}`, params: [email, me.email] },
      { sql: `UPDATE people SET grants = '[]' WHERE email = ? AND ${stillHere}`, params: [email, me.email] },
      insertEvent(
        {
          id: crypto.randomUUID(),
          at: iso(Date.now()),
          by: me.email,
          type: "people",
          title: `${me.name} removed ${email}'s access`,
          detail: "",
          requestId: null,
          credential: null,
        },
        { sql: stillHere, params: [me.email] },
      ),
    ]);
    return {};
  }

  /** A route for callers who aren't signed in yet. It still takes only JSON, which another site's form can't post. */
  const open = (path: string, handle: (asked: Asked) => Promise<Response>): Route =>
    defineRoute({
      method: "POST",
      path,
      params: {},
      signIn: "none",
      body: {},
      async handle(asked, { migrated }) {
        await migrated();
        return handle(asked);
      },
    });

  return [
    defineRoute({
      method: "GET",
      path: "/api/auth/status",
      params: {},
      signIn: "none",
      async handle(_asked, { migrated }) {
        await migrated();
        return json({ setup: !(await anyPasskey(db)) });
      },
    }),
    open("/api/auth/register/options", startRegistration),
    open("/api/auth/register/verify", register),
    open("/api/auth/sign-in/options", startSignIn),
    open("/api/auth/sign-in/verify", signIn),
    open("/api/auth/sign-out", signOut),
    defineRoute({ method: "POST", path: "/api/auth/links", params: {}, signIn: "person", body: {}, handle: makeLink }),
    defineRoute({
      method: "POST",
      path: "/api/auth/revoke",
      params: {},
      signIn: "person",
      body: {},
      handle: (asked) => written(asked.me, () => removeAccess(asked)),
    }),
  ];
}
