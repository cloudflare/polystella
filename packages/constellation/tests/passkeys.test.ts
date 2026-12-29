import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { sqlite } from "../src/node/index.js";
import { issueRecoveryLink, runRecover } from "../src/node/recover.js";
import { type SqlDatabase, createConstellation, memorySnapshots, passkeys } from "../src/server/index.js";
import { migrate } from "../src/server/sql.js";
import { readingEverything } from "./fixtures.js";

const ORIGIN = "https://glossary.test";
const ADMIN = "inger@example.com";
const SECOND_ADMIN = "lead@example.com";

const encode = (text: string) => new TextEncoder().encode(text);
const b64 = (data: Uint8Array) => Buffer.from(data).toString("base64url");
const concat = (...parts: (Uint8Array | number[])[]) => new Uint8Array(parts.flatMap((p) => [...p]));
const digest = async (data: Uint8Array<ArrayBuffer>) => new Uint8Array(await crypto.subtle.digest("SHA-256", data));
const uint32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];

type Cbor = number | string | Uint8Array | Map<number | string, Cbor>;

/** Just enough CBOR for an attestation object and a COSE key. */
function cbor(value: Cbor): Uint8Array {
  const head = (major: number, n: number) =>
    n < 24 ? [(major << 5) | n] : n < 256 ? [(major << 5) | 24, n] : [(major << 5) | 25, n >> 8, n & 255];
  if (typeof value === "number") return new Uint8Array(value >= 0 ? head(0, value) : head(1, -1 - value));
  if (typeof value === "string") return concat(head(3, encode(value).length), encode(value));
  if (value instanceof Uint8Array) return concat(head(2, value.length), value);
  return concat(head(5, value.size), ...[...value].flatMap(([k, v]) => [cbor(k), cbor(v)]));
}

/** Web Crypto signs ECDSA as r‖s; WebAuthn sends DER. */
function der(signature: Uint8Array): Uint8Array {
  const integer = (bytes: Uint8Array) => {
    let i = 0;
    while (i < bytes.length - 1 && bytes[i] === 0) i++;
    const trimmed = bytes.slice(i);
    const body = (trimmed[0] ?? 0) & 0x80 ? concat([0], trimmed) : trimmed;
    return concat([0x02, body.length], body);
  };
  const body = concat(integer(signature.slice(0, 32)), integer(signature.slice(32)));
  return concat([0x30, body.length], body);
}

interface Options {
  challenge: string;
  rp?: { id: string };
  rpId?: string;
  user?: { id: string; name: string };
}

/** A software passkey: an ES256 key that answers WebAuthn the way a browser would. */
class Authenticator {
  readonly id = crypto.getRandomValues(new Uint8Array(16));
  counter = 0;
  private constructor(
    private readonly keys: CryptoKeyPair,
    private readonly rsa = false,
  ) {}

  static async create() {
    return new Authenticator(await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]));
  }

  /** A fixed key, so a coordinate that starts with a zero byte (1 in 256 random keys) is tested every run. */
  static async fromJwk(jwk: { crv: string; d: string; x: string; y: string }) {
    const algorithm = { name: "ECDSA", namedCurve: "P-256" };
    const privateJwk = { ...jwk, kty: "EC" };
    const { d: _private, ...publicJwk } = privateJwk;
    return new Authenticator({
      privateKey: await crypto.subtle.importKey("jwk", privateJwk, algorithm, false, ["sign"]),
      publicKey: await crypto.subtle.importKey("jwk", publicJwk, algorithm, true, ["verify"]),
    });
  }

  static async createRsa() {
    const algorithm = { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" };
    return new Authenticator(await crypto.subtle.generateKey(algorithm, true, ["sign", "verify"]), true);
  }

  private async coseKey(longX = false) {
    if (this.rsa) {
      const jwk = await crypto.subtle.exportKey("jwk", this.keys.publicKey);
      return cbor(
        new Map<number, Cbor>([
          [1, 3],
          [3, -257],
          [-1, new Uint8Array(Buffer.from(String(jwk.n), "base64url"))],
          [-2, new Uint8Array(Buffer.from(String(jwk.e), "base64url"))],
        ]),
      );
    }
    const raw = new Uint8Array(await crypto.subtle.exportKey("raw", this.keys.publicKey));
    return cbor(
      new Map<number, Cbor>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, longX ? concat([0], raw.slice(1, 33)) : raw.slice(1, 33)],
        [-3, raw.slice(33)],
      ]),
    );
  }

  /** `flags` and `rpId` let tests send what a broken or hostile authenticator would. */
  async register(options: Options, origin = ORIGIN, { flags = 0x45, rpId = options.rp?.id ?? "", authId = this.id, longX = false } = {}) {
    const coseKey = await this.coseKey(longX);
    const authData = concat(
      await digest(encode(rpId)),
      [flags],
      uint32(this.counter),
      new Uint8Array(16),
      [0, authId.length],
      authId,
      coseKey,
    );
    const clientDataJSON = encode(JSON.stringify({ type: "webauthn.create", challenge: options.challenge, origin, crossOrigin: false }));
    const attestationObject = cbor(
      new Map<string, Cbor>([
        ["fmt", "none"],
        ["attStmt", new Map()],
        ["authData", authData],
      ]),
    );
    return {
      id: b64(this.id),
      rawId: b64(this.id),
      type: "public-key",
      response: { clientDataJSON: b64(clientDataJSON), attestationObject: b64(attestationObject) },
    };
  }

  async signIn(
    options: Options,
    { origin = ORIGIN, counter = ++this.counter, tamper = false, flags = 0x05, rpId = options.rpId ?? "", crossOrigin = false } = {},
  ) {
    const authenticatorData = concat(await digest(encode(rpId)), [flags], uint32(counter));
    const clientDataJSON = encode(JSON.stringify({ type: "webauthn.get", challenge: options.challenge, origin, crossOrigin }));
    const message = concat(authenticatorData, await digest(clientDataJSON));
    const algorithm = this.rsa ? { name: "RSASSA-PKCS1-v1_5" } : { name: "ECDSA", hash: "SHA-256" };
    const signature = new Uint8Array(await crypto.subtle.sign(algorithm, this.keys.privateKey, message));
    if (tamper) signature[10] = (signature[10] ?? 0) ^ 1;
    return {
      id: b64(this.id),
      rawId: b64(this.id),
      type: "public-key",
      response: {
        clientDataJSON: b64(clientDataJSON),
        authenticatorData: b64(authenticatorData),
        signature: b64(this.rsa ? signature : der(signature)),
      },
    };
  }
}

let db: SqlDatabase;
let app: ReturnType<typeof createConstellation>;

const makeApp = (origin = ORIGIN) => {
  db = sqlite();
  app = readingEverything(createConstellation)({
    db,
    snapshots: memorySnapshots(),
    identity: passkeys({ origin }),
    admins: [ADMIN, SECOND_ADMIN],
  });
};

beforeEach(() => makeApp());

async function call(method: string, path: string, body?: unknown, cookie?: string) {
  const response = await app.fetch(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(cookie ? { cookie } : {}) },
      body: body === undefined ? null : JSON.stringify(body),
    }),
  );
  const setCookie = response.headers.get("set-cookie") ?? "";
  return {
    status: response.status,
    requestId: response.headers.get("x-request-id"),
    body: (await response.json()) as Record<string, unknown> & { error?: string; options?: Options },
    setCookie,
    cookie: setCookie.split(";")[0] ?? "",
  };
}

const optionsOf = (answer: { body: { options?: Options } }): Options => {
  if (!answer.body.options) throw new Error(`No options in ${JSON.stringify(answer.body)}`);
  return answer.body.options;
};

async function setUp(email = ADMIN, name = "Inger", key?: Authenticator) {
  key ??= await Authenticator.create();
  const options = optionsOf(await call("POST", "/api/auth/register/options", { email, name }));
  const done = await call("POST", "/api/auth/register/verify", { credential: await key.register(options), name });
  expect(done.status).toBe(200);
  return { key, cookie: done.cookie, setCookie: done.setCookie };
}

async function signIn(key: Authenticator, settings: Parameters<Authenticator["signIn"]>[1] = {}) {
  const options = optionsOf(await call("POST", "/api/auth/sign-in/options", {}));
  return call("POST", "/api/auth/sign-in/verify", { credential: await key.signIn(options, settings) });
}

async function invite(adminCookie: string, email: string, name: string) {
  const { body } = await call("POST", "/api/auth/links", { email }, adminCookie);
  const token = String(body.url).split("#sign-in=")[1];
  const key = await Authenticator.create();
  const options = optionsOf(await call("POST", "/api/auth/register/options", { token }));
  const done = await call("POST", "/api/auth/register/verify", { credential: await key.register(options), token, name });
  expect(done.status).toBe(200);
  return { key, cookie: done.cookie, token };
}

describe("passkey sign-in", () => {
  it("sets up the first admin, then signs in with the same passkey", async () => {
    expect((await call("GET", "/api/auth/status")).body).toEqual({ setup: true });
    expect((await call("GET", "/api/state")).status).toBe(401);
    expect((await call("POST", "/api/auth/register/options", { email: "roberta@example.com" })).status).toBe(403);

    const options = optionsOf(await call("POST", "/api/auth/register/options", { email: "Inger@example.com", name: "Inger" }));
    expect(options.rp?.id).toBe("glossary.test");
    const { key, cookie, setCookie } = await setUp();
    expect(setCookie).toMatch(/^__Host-constellation-session=[\w-]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000; Secure$/);

    const { body } = await call("GET", "/api/state", undefined, cookie);
    expect(body.me).toMatchObject({ email: ADMIN, name: "Inger", admin: true });
    expect(body.signIn).toBe("passkeys");
    expect((await call("GET", "/api/auth/status")).body).toEqual({ setup: false });
    expect((await call("POST", "/api/auth/register/options", { email: ADMIN })).status).toBe(409);

    const again = await signIn(key);
    expect(again.status).toBe(200);
    expect((await call("GET", "/api/state", undefined, again.cookie)).body.me).toMatchObject({ email: ADMIN });
  });

  it.each([
    [
      "x",
      {
        crv: "P-256",
        d: "G93avtAEhWqoocos5cXaksW7HXaSNFbd7bkgHtqj2YA",
        x: "ACHje020Y3KMae_riMvO8zLHs9HnQjwmEiX_M09RBPI",
        y: "2kt9qRJyeZJI_55_k-qcnrucjhj5dnYtrkqc5G4EA4M",
      },
    ],
    [
      "y",
      {
        crv: "P-256",
        d: "pbYAwilnskSmqwywtIHZC4TZX4dyDm0c-wR87oGUUL0",
        x: "Ov1PRi8FHVEXTNlyn-sXzmp1bytqdO7IlgbRGwcbdvg",
        y: "ADkYqQt_bw2_Q623e8WTd29zMmCGRN3g3N2-IQMKa_I",
      },
    ],
  ])("signs in with a key whose %s coordinate starts with a zero byte", async (_coordinate, jwk) => {
    const { key } = await setUp(ADMIN, "Inger", await Authenticator.fromJwk(jwk));
    expect((await signIn(key)).status).toBe(200);
  });

  it("refuses a key coordinate longer than 32 bytes instead of storing a truncated key", async () => {
    const key = await Authenticator.create();
    const options = optionsOf(await call("POST", "/api/auth/register/options", { email: ADMIN }));
    const done = await call("POST", "/api/auth/register/verify", { credential: await key.register(options, ORIGIN, { longX: true }) });
    expect(done.status).toBe(400);
    expect(done.setCookie).toBe("");
    expect((await call("GET", "/api/auth/status")).body).toEqual({ setup: true });
  });

  it("lets only one of two people racing through setup win", async () => {
    const first = await Authenticator.create();
    const second = await Authenticator.create();
    const firstOptions = optionsOf(await call("POST", "/api/auth/register/options", { email: ADMIN }));
    const secondOptions = optionsOf(await call("POST", "/api/auth/register/options", { email: SECOND_ADMIN }));
    expect((await call("POST", "/api/auth/register/verify", { credential: await first.register(firstOptions) })).status).toBe(200);
    const late = await call("POST", "/api/auth/register/verify", { credential: await second.register(secondOptions) });
    expect(late.status).toBe(409);
    expect(late.setCookie).toBe("");
  });

  it("rejects another origin, a reused challenge, a bad signature, an unknown passkey and a replayed counter", async () => {
    const { key } = await setUp();
    const elsewhere = await signIn(key, { origin: "https://evil.test" });
    expect(elsewhere.status).toBe(400);
    expect(elsewhere.body.error).toContain("Passkeys only work at https://glossary.test");

    const options = optionsOf(await call("POST", "/api/auth/sign-in/options", {}));
    const credential = await key.signIn(options);
    expect((await call("POST", "/api/auth/sign-in/verify", { credential })).status).toBe(200);
    expect((await call("POST", "/api/auth/sign-in/verify", { credential })).status).toBe(400);

    expect((await signIn(key, { tamper: true })).status).toBe(401);
    expect((await signIn(await Authenticator.create())).body.error).toContain("isn't registered here");
    expect((await signIn(key, { counter: 1 })).status).toBe(401);
    expect((await signIn(key)).status).toBe(200);
  });

  it("invites people with single-use links", async () => {
    const admin = await setUp();
    expect((await call("POST", "/api/auth/links", { email: "roberta@example.com" })).status).toBe(401);
    const link = await call("POST", "/api/auth/links", { email: "Roberta@example.com" }, admin.cookie);
    expect(String(link.body.url)).toMatch(/^https:\/\/glossary\.test\/#sign-in=[\w-]{43}$/);
    const listed = await call("GET", "/api/state", undefined, admin.cookie);
    expect(listed.body.people).toContainEqual(expect.objectContaining({ email: "roberta@example.com", grants: [] }));

    const token = String(link.body.url).split("#sign-in=")[1];
    const key = await Authenticator.create();
    const options = optionsOf(await call("POST", "/api/auth/register/options", { token }));
    expect(options.user?.name).toBe("roberta@example.com");
    const done = await call("POST", "/api/auth/register/verify", { credential: await key.register(options), token, name: "Roberta" });
    expect(done.status).toBe(200);
    expect((await call("GET", "/api/state", undefined, done.cookie)).body.me).toMatchObject({
      email: "roberta@example.com",
      name: "Roberta",
      admin: false,
    });

    const reused = await call("POST", "/api/auth/register/options", { token });
    expect(reused.status).toBe(400);
    expect(reused.body.error).toContain("expired or was already used");

    expect((await call("POST", "/api/auth/links", { email: "someone@example.com" }, done.cookie)).status).toBe(403);
    expect((await call("POST", "/api/auth/links", { email: "roberta@example.com" }, done.cookie)).status).toBe(200);
  });

  it("refuses a link used twice at once and an expired link", async () => {
    const admin = await setUp();
    const { body } = await call("POST", "/api/auth/links", { email: "roberta@example.com" }, admin.cookie);
    const token = String(body.url).split("#sign-in=")[1];
    const [a, b] = [await Authenticator.create(), await Authenticator.create()];
    const optionsA = optionsOf(await call("POST", "/api/auth/register/options", { token }));
    const optionsB = optionsOf(await call("POST", "/api/auth/register/options", { token }));
    expect((await call("POST", "/api/auth/register/verify", { credential: await a.register(optionsA), token })).status).toBe(200);
    expect((await call("POST", "/api/auth/register/verify", { credential: await b.register(optionsB), token })).status).toBe(400);

    const expiring = await call("POST", "/api/auth/links", { email: "sam@example.com" }, admin.cookie);
    await db.batch([{ sql: "UPDATE sign_in_links SET expires_at = ?", params: ["2000-01-01T00:00:00.000Z"] }]);
    const expired = await call("POST", "/api/auth/register/options", { token: String(expiring.body.url).split("#sign-in=")[1] });
    expect(expired.status).toBe(400);
  });

  it("keeps sign-in, links and sign-out working without asking for the overview, and refuses a removal that doesn't", async () => {
    const admin = await setUp();
    // Plain app: the one the other tests use adds the overview to every write.
    app = createConstellation({ db, snapshots: memorySnapshots(), identity: passkeys({ origin: ORIGIN }), admins: [ADMIN, SECOND_ADMIN] });
    const roberta = await invite(admin.cookie, "roberta@example.com", "Roberta");
    expect((await signIn(roberta.key)).status).toBe(200);

    const refused = await call("POST", "/api/auth/revoke", { email: "roberta@example.com" }, admin.cookie);
    expect([refused.status, refused.body.error]).toEqual([400, "This page is from before an update. Reload it, then try again."]);
    expect((await signIn(roberta.key)).status).toBe(200);
    expect((await call("POST", "/api/auth/revoke?answer=overview", { email: "roberta@example.com" }, admin.cookie)).status).toBe(200);
    expect((await signIn(roberta.key)).status).toBe(401);
    expect((await call("POST", "/api/auth/sign-out", {}, admin.cookie)).setCookie).toContain("Max-Age=0");
  });

  it("removes access and signs out", async () => {
    const admin = await setUp();
    const roberta = await invite(admin.cookie, "roberta@example.com", "Roberta");
    expect((await call("POST", "/api/auth/revoke", { email: ADMIN }, roberta.cookie)).status).toBe(403);
    expect((await call("POST", "/api/auth/revoke", { email: ADMIN }, admin.cookie)).status).toBe(400);

    const stale = await call("POST", "/api/auth/revoke?answer=state", { email: "roberta@example.com" }, admin.cookie);
    expect([stale.status, stale.body.error]).toEqual([400, "This page is from before an update. Reload it, then try again."]);
    expect((await call("GET", "/api/state", undefined, roberta.cookie)).status).toBe(200);
    const revoked = await call("POST", "/api/auth/revoke", { email: "roberta@example.com" }, admin.cookie);
    expect(revoked.status).toBe(200);
    expect(revoked.body.events).toContainEqual(expect.objectContaining({ title: "Inger removed roberta@example.com's access" }));
    expect((await call("GET", "/api/state", undefined, roberta.cookie)).status).toBe(401);
    expect((await signIn(roberta.key)).status).toBe(401);

    const out = await call("POST", "/api/auth/sign-out", {}, admin.cookie);
    expect(out.setCookie).toContain("Max-Age=0");
    expect((await call("GET", "/api/state", undefined, admin.cookie)).status).toBe(401);
  });

  it("gives sign-in and setup answers a request id next to their session cookie, and logs neither", async () => {
    const lines: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));
    const key = await Authenticator.create();
    const options = optionsOf(await call("POST", "/api/auth/register/options", { email: ADMIN }));
    const done = await call("POST", "/api/auth/register/verify", { credential: await key.register(options) });
    const again = await signIn(key);
    const refused = await signIn(await Authenticator.create());
    log.mockRestore();

    expect([done.status, again.status, refused.status]).toEqual([200, 200, 401]);
    for (const answer of [done, again]) expect(answer.setCookie).toContain("HttpOnly");
    expect(refused.setCookie).toBe("");
    expect(refused.body.requestId).toBe(refused.requestId);
    const records = lines.map((line) => JSON.parse(line) as { requestId: string; route: string; status: number });
    expect(records.map((r) => r.requestId)).toEqual(expect.arrayContaining([done.requestId, again.requestId, refused.requestId]));
    expect(records.find((r) => r.requestId === refused.requestId)).toMatchObject({ route: "/api/auth/sign-in/verify", status: 401 });
    for (const text of [done.cookie.split("=")[1] ?? "?", again.cookie.split("=")[1] ?? "?", ADMIN]) {
      expect(lines.join("\n")).not.toContain(text);
    }
  });

  it("uses a plain cookie on http://localhost", async () => {
    makeApp("http://localhost:8787");
    const key = await Authenticator.create();
    const options = optionsOf(await call("POST", "/api/auth/register/options", { email: ADMIN }));
    const done = await call("POST", "/api/auth/register/verify", { credential: await key.register(options, "http://localhost:8787") });
    expect(done.setCookie).toMatch(/^constellation-session=[\w-]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000$/);
  });

  it("stays off with an external sign-in", async () => {
    app = readingEverything(createConstellation)({
      db: sqlite(),
      snapshots: memorySnapshots(),
      identity: async () => ({ email: ADMIN }),
      admins: [ADMIN],
    });
    expect((await call("GET", "/api/auth/status")).status).toBe(404);
    expect((await call("GET", "/api/state")).body.signIn).toBe("external");
  });

  it("needs an https origin, or http on localhost", () => {
    expect(() => passkeys({ origin: "ftp://glossary.test" })).toThrow("needs an https origin");
    expect(() => passkeys({ origin: "http://glossary.test" })).toThrow("needs an https origin");
    expect(passkeys({ origin: "http://127.0.0.1:8787" }).origin).toBe("http://127.0.0.1:8787");
    expect(passkeys({ origin: "https://glossary.test/some/path" }).origin).toBe(ORIGIN);
  });

  it("clears publish rights on removal and can't leave nobody with a passkey", async () => {
    const admin = await setUp();
    const lead = await invite(admin.cookie, SECOND_ADMIN, "Lead");
    const roberta = await invite(admin.cookie, "roberta@example.com", "Roberta");
    await call(
      "POST",
      "/api/people",
      { email: "roberta@example.com", name: "Roberta", grants: [{ project: "*", source: "*", locale: "*" }] },
      admin.cookie,
    );
    const revoked = await call("POST", "/api/auth/revoke", { email: "roberta@example.com" }, admin.cookie);
    expect(revoked.body.people).toContainEqual(expect.objectContaining({ email: "roberta@example.com", grants: [] }));
    expect((await call("GET", "/api/state", undefined, roberta.cookie)).status).toBe(401);

    // Two admins removing each other at once: the lead's request got past sign-in before the admin's removal landed,
    // which a session row left for the lead stands in for.
    expect((await call("GET", "/api/state", undefined, lead.cookie)).status).toBe(200);
    expect((await call("POST", "/api/auth/revoke", { email: SECOND_ADMIN }, admin.cookie)).status).toBe(200);
    const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", encode("stale")))]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    await db.batch([
      { sql: "INSERT INTO sessions (hash, email, expires_at) VALUES (?, ?, ?)", params: [hash, SECOND_ADMIN, "2999-01-01T00:00:00.000Z"] },
    ]);
    expect((await call("POST", "/api/auth/revoke", { email: ADMIN }, "__Host-constellation-session=stale")).status).toBe(200);
    expect((await call("GET", "/api/auth/status")).body).toEqual({ setup: false });
    expect((await signIn(admin.key)).status).toBe(200);
  });

  it("refuses a cross-origin assertion and a counter that goes back to 0", async () => {
    const { key } = await setUp();
    expect((await signIn(key, { crossOrigin: true })).status).toBe(400);
    expect((await signIn(key, { counter: 5 })).status).toBe(200);
    expect((await signIn(key, { counter: 0 })).status).toBe(401);
  });
});

describe("passkey sign-in: hostile input", () => {
  const startSetup = async (email = ADMIN) => optionsOf(await call("POST", "/api/auth/register/options", { email }));
  const startLink = async (cookie: string, email: string) => {
    const { body } = await call("POST", "/api/auth/links", { email }, cookie);
    const token = String(body.url).split("#sign-in=")[1];
    return { token, options: optionsOf(await call("POST", "/api/auth/register/options", { token })) };
  };

  it("rejects registrations whose authenticator data is wrong", async () => {
    const key = await Authenticator.create();
    const cases: [string, Parameters<Authenticator["register"]>[2]][] = [
      ["wrong rpId hash", { rpId: "evil.test" }],
      ["no user presence", { flags: 0x44 }],
      ["no attested credential", { flags: 0x01 }],
    ];
    for (const [label, tweak] of cases) {
      const options = await startSetup();
      const done = await call("POST", "/api/auth/register/verify", { credential: await key.register(options, ORIGIN, tweak) });
      expect(done.status, label).toBe(400);
      expect(done.setCookie, label).toBe("");
    }
    const options = await startSetup();
    const credential = await key.register(options, ORIGIN, { authId: crypto.getRandomValues(new Uint8Array(16)) });
    expect((await call("POST", "/api/auth/register/verify", { credential })).status).toBe(400);
    expect((await call("GET", "/api/auth/status")).body).toEqual({ setup: true });
  });

  it("rejects sign-ins with the wrong rpId hash or no user presence", async () => {
    const { key } = await setUp();
    expect((await signIn(key, { rpId: "evil.test" })).status).toBe(401);
    expect((await signIn(key, { flags: 0x04 })).status).toBe(401);
    expect((await signIn(key)).status).toBe(200);
  });

  it("keeps challenges to the one purpose they were started for", async () => {
    const admin = await setUp();
    const key = await Authenticator.create();
    const verify = async (options: Options, token?: string) =>
      call("POST", "/api/auth/register/verify", { credential: await key.register(options), ...(token ? { token } : {}) });

    const link = await startLink(admin.cookie, "roberta@example.com");
    const other = await startLink(admin.cookie, "sam@example.com");
    expect((await verify(link.options)).status).toBe(400); // a link's challenge without its token
    expect((await verify(link.options, link.token)).status).toBe(400); // and it was used up by the attempt above

    const second = await startLink(admin.cookie, "roberta@example.com");
    expect((await verify(second.options, other.token)).status).toBe(400); // another link's token

    // A sign-in challenge works for neither registering nor a later sign-in.
    const signInOptions = optionsOf(await call("POST", "/api/auth/sign-in/options", {}));
    expect((await verify({ ...signInOptions, rp: { id: "glossary.test" } })).status).toBe(400);

    // A registration challenge can't be used to sign in.
    const registration = optionsOf(await call("POST", "/api/auth/register/options", { token: other.token }));
    const forged = await admin.key.signIn({ ...registration, rpId: "glossary.test" });
    expect((await call("POST", "/api/auth/sign-in/verify", { credential: forged })).status).toBe(400);

    // Nothing above registered anyone.
    const [count] = await db.all("SELECT COUNT(*) AS n FROM passkeys");
    expect(count?.n).toBe(1);
  });

  it("refuses setup finished with a link challenge and the reverse", async () => {
    const admin = await setUp();
    await db.batch([{ sql: "DELETE FROM passkeys", params: [] }]);
    const link = await startLink(admin.cookie, "roberta@example.com");
    const setup = await startSetup();
    const key = await Authenticator.create();
    expect((await call("POST", "/api/auth/register/verify", { credential: await key.register(setup), token: link.token })).status).toBe(
      400,
    );
    expect((await call("POST", "/api/auth/register/verify", { credential: await key.register(link.options) })).status).toBe(400);
  });

  it("takes the person from the challenge, not from the verify request", async () => {
    const options = await startSetup();
    const key = await Authenticator.create();
    const done = await call("POST", "/api/auth/register/verify", {
      credential: await key.register(options),
      email: "evil@example.com",
      admin: true,
    });
    expect(done.status).toBe(200);
    expect((await call("GET", "/api/state", undefined, done.cookie)).body.me).toMatchObject({ email: ADMIN });
  });

  it("refuses an expired challenge", async () => {
    const options = await startSetup();
    await db.batch([{ sql: "UPDATE challenges SET expires_at = ?", params: ["2000-01-01T00:00:00.000Z"] }]);
    const key = await Authenticator.create();
    expect((await call("POST", "/api/auth/register/verify", { credential: await key.register(options) })).status).toBe(400);
  });

  it("stops honouring a session after it expires", async () => {
    const admin = await setUp();
    expect((await call("GET", "/api/state", undefined, admin.cookie)).status).toBe(200);
    await db.batch([{ sql: "UPDATE sessions SET expires_at = ?", params: ["2000-01-01T00:00:00.000Z"] }]);
    expect((await call("GET", "/api/state", undefined, admin.cookie)).status).toBe(401);
  });

  it("only signs out on a JSON request, so another site's form can't do it", async () => {
    const admin = await setUp();
    const form = await app.fetch(
      new Request(`${ORIGIN}/api/auth/sign-out`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie: admin.cookie },
        body: "a=b",
      }),
    );
    expect(form.status).toBe(415);
    expect(form.headers.get("set-cookie")).toBeNull();
    expect((await call("GET", "/api/state", undefined, admin.cookie)).status).toBe(200);
  });

  it("checks the email on links and revokes", async () => {
    const admin = await setUp();
    expect((await call("POST", "/api/auth/links", { email: "not-an-email" }, admin.cookie)).status).toBe(400);
    expect((await call("POST", "/api/auth/links", {}, admin.cookie)).status).toBe(400);
    expect((await call("POST", "/api/auth/revoke", { email: "not-an-email" }, admin.cookie)).status).toBe(400);
    expect((await call("POST", "/api/auth/revoke", { email: "never@example.com" }, admin.cookie)).status).toBe(200);
  });

  it("refuses new sign-ins when too many are open, without blocking setup, and recovers once they expire", async () => {
    await call("GET", "/api/auth/status"); // creates the tables
    const soon = new Date(Date.now() + 60_000).toISOString();
    const rows = Array.from({ length: 10_000 }, (_, i) => ({
      sql: "INSERT INTO challenges (challenge, purpose, expires_at) VALUES (?, 'sign-in', ?)",
      params: [`c${i}`, soon],
    }));
    await db.batch(rows);
    expect((await call("POST", "/api/auth/sign-in/options", {})).status).toBe(429);
    expect((await call("POST", "/api/auth/register/options", { email: ADMIN })).status).toBe(200);
    await db.batch([{ sql: "UPDATE challenges SET expires_at = ?", params: ["2000-01-01T00:00:00.000Z"] }]);
    expect((await call("POST", "/api/auth/sign-in/options", {})).status).toBe(200);
  });

  it("works with an RS256 passkey", async () => {
    const key = await Authenticator.createRsa();
    await setUp(ADMIN, "Inger", key);
    expect((await signIn(key)).status).toBe(200);
    expect((await signIn(key, { tamper: true })).status).toBe(401);
  });
});

describe("operator recovery", () => {
  const OTHER = "roberta@example.com";
  const recoveryOptions = { admins: [ADMIN, SECOND_ADMIN], origin: ORIGIN, operator: "ops" };
  const issue = async (email = ADMIN) => {
    const url = await issueRecoveryLink(db, { ...recoveryOptions, email });
    return String(url.split("#recover=")[1]);
  };
  const startRecovery = (recovery: string) => call("POST", "/api/auth/register/options", { recovery });
  async function recover(recovery: string, key?: Authenticator) {
    key ??= await Authenticator.create();
    const options = optionsOf(await startRecovery(recovery));
    return { key, done: await call("POST", "/api/auth/register/verify", { credential: await key.register(options), recovery }) };
  }
  const rows = async (table: string, where = "1 = 1", params: string[] = []) =>
    db.all(`SELECT * FROM ${table} WHERE ${where} ORDER BY 1`, params);
  const accessOf = async (email: string) => ({
    passkeys: await rows("passkeys", "email = ?", [email]),
    sessions: await rows("sessions", "email = ?", [email]),
    links: await rows("sign_in_links", "email = ?", [email]),
    people: await rows("people", "email = ?", [email]),
  });
  /** An admin, a second admin and a non-admin, each with a passkey, a session and an unused self-made sign-in link. */
  async function team() {
    const admin = await setUp();
    const lead = await invite(admin.cookie, SECOND_ADMIN, "Lead");
    const roberta = await invite(admin.cookie, OTHER, "Roberta");
    const selfLink = async (cookie: string, email: string) =>
      String(String((await call("POST", "/api/auth/links", { email }, cookie)).body.url).split("#sign-in=")[1]);
    return {
      admin: { ...admin, link: await selfLink(admin.cookie, ADMIN) },
      lead: { ...lead, link: await selfLink(lead.cookie, SECOND_ADMIN) },
      roberta: { ...roberta, link: await selfLink(roberta.cookie, OTHER) },
    };
  }

  it("lets a locked-out admin back in, and replaces their old access only then", async () => {
    const { admin, lead, roberta } = await team();
    const others = { lead: await accessOf(SECOND_ADMIN), roberta: await accessOf(OTHER) };
    const recovery = await issue();
    const [link] = await rows("recovery_links");
    expect(Date.parse(String(link?.expires_at)) - Date.now()).toBeGreaterThan(59 * 60_000);
    expect(Date.parse(String(link?.expires_at)) - Date.now()).toBeLessThanOrEqual(60 * 60_000);

    // Issuing alone changes none of the admin's access.
    expect((await call("GET", "/api/state", undefined, admin.cookie)).status).toBe(200);
    expect((await signIn(admin.key)).status).toBe(200);

    const { key, done } = await recover(recovery);
    expect(done.status).toBe(200);
    const state = await call("GET", "/api/state", undefined, done.cookie);
    expect(state.body.me).toMatchObject({ email: ADMIN, admin: true });
    expect((await signIn(key)).status).toBe(200);

    expect((await signIn(admin.key)).status).toBe(401);
    expect((await call("GET", "/api/state", undefined, admin.cookie)).status).toBe(401);
    expect((await call("POST", "/api/auth/register/options", { token: admin.link })).status).toBe(400);
    expect((await startRecovery(recovery)).status).toBe(400);
    expect(await rows("recovery_links")).toEqual([]);

    expect({ lead: await accessOf(SECOND_ADMIN), roberta: await accessOf(OTHER) }).toEqual(others);
    expect((await call("GET", "/api/state", undefined, lead.cookie)).status).toBe(200);
    expect((await call("GET", "/api/state", undefined, roberta.cookie)).status).toBe(200);
    expect((await call("GET", "/api/auth/status")).body).toEqual({ setup: false });
  });

  it("works when the passkeys table was emptied by hand, and closes setup again", async () => {
    await setUp();
    await db.batch([{ sql: "DELETE FROM passkeys", params: [] }]);
    expect((await call("GET", "/api/auth/status")).body).toEqual({ setup: true });
    const { key, done } = await recover(await issue());
    expect(done.status).toBe(200);
    expect((await call("GET", "/api/auth/status")).body).toEqual({ setup: false });
    expect((await call("GET", "/api/state", undefined, done.cookie)).body.me).toMatchObject({ email: ADMIN, admin: true });
    expect((await call("POST", "/api/auth/register/options", { email: SECOND_ADMIN })).status).toBe(409);
    expect((await signIn(key)).status).toBe(200);
  });

  it("keeps the admin's name and grants unless a new name is sent, and cancels links another admin made for them", async () => {
    const { admin, lead } = await team();
    const grants = [{ project: "*", source: "*", locale: "*" }];
    await call("POST", "/api/people", { email: SECOND_ADMIN, name: "Lead", grants }, admin.cookie);
    const person = async () => (await rows("people", "email = ?", [SECOND_ADMIN]))[0];
    const before = await person();
    const byAdmin = String(
      String((await call("POST", "/api/auth/links", { email: SECOND_ADMIN }, admin.cookie)).body.url).split("#sign-in=")[1],
    );
    expect((await recover(await issue(SECOND_ADMIN))).done.status).toBe(200);
    expect(await person()).toEqual(before);
    expect((await call("POST", "/api/auth/register/options", { token: byAdmin })).status).toBe(400);
    expect((await call("GET", "/api/state", undefined, lead.cookie)).status).toBe(401);

    const key = await Authenticator.create();
    const recovery = await issue(SECOND_ADMIN);
    const options = optionsOf(await startRecovery(recovery));
    const named = await call("POST", "/api/auth/register/verify", { credential: await key.register(options), recovery, name: "Lead Two" });
    expect(named.status).toBe(200);
    expect(await person()).toMatchObject({ name: "Lead Two", grants: before?.grants });
  });

  it("only recovers admins, and writes nothing otherwise", async () => {
    await setUp();
    const before = { links: await rows("recovery_links"), events: await rows("events") };
    await expect(issueRecoveryLink(db, { ...recoveryOptions, email: OTHER })).rejects.toThrow("isn't in ADMINS");
    await expect(issueRecoveryLink(db, { ...recoveryOptions, email: ADMIN, origin: "http://glossary.test" })).rejects.toThrow("https");
    expect({ links: await rows("recovery_links"), events: await rows("events") }).toEqual(before);

    // An admin dropped from ADMINS after the link was made can't use it.
    const recovery = await issue();
    app = readingEverything(createConstellation)({
      db,
      snapshots: memorySnapshots(),
      identity: passkeys({ origin: ORIGIN }),
      admins: [SECOND_ADMIN],
    });
    expect((await startRecovery(recovery)).status).toBe(400);
  });

  it("works once and only for an hour, and an expired link changes nothing", async () => {
    await team();
    const recovery = await issue();
    const [a, b] = [await Authenticator.create(), await Authenticator.create()];
    const optionsA = optionsOf(await startRecovery(recovery));
    const optionsB = optionsOf(await startRecovery(recovery));
    expect((await call("POST", "/api/auth/register/verify", { credential: await a.register(optionsA), recovery })).status).toBe(200);
    const second = await call("POST", "/api/auth/register/verify", { credential: await b.register(optionsB), recovery });
    expect(second.status).toBe(400);
    expect(second.body.error).toContain("recovery link");

    const before = await accessOf(SECOND_ADMIN);
    const expiring = await issue(SECOND_ADMIN);
    const options = optionsOf(await startRecovery(expiring));
    await db.batch([{ sql: "UPDATE recovery_links SET expires_at = ?", params: ["2000-01-01T00:00:00.000Z"] }]);
    const late = await call("POST", "/api/auth/register/verify", { credential: await b.register(options), recovery: expiring });
    expect(late.status).toBe(400);
    expect((await startRecovery(expiring)).status).toBe(400);
    expect(await accessOf(SECOND_ADMIN)).toEqual(before);
  });

  it("cancels earlier recovery links for the same admin only, and nothing else, when a new one is made", async () => {
    const { admin } = await team();
    const first = await issue();
    const lead = await issue(SECOND_ADMIN);
    const before = await accessOf(ADMIN);
    const second = await issue();
    expect(await accessOf(ADMIN)).toEqual(before);
    expect((await call("POST", "/api/auth/register/options", { token: admin.link })).status).toBe(200);

    expect((await startRecovery(first)).status).toBe(400);
    expect((await recover(lead)).done.status).toBe(200);
    expect((await recover(second)).done.status).toBe(200);
  });

  it("refuses a link replaced between starting and finishing, and leaves access as it was", async () => {
    const { admin } = await team();
    const first = await issue();
    const key = await Authenticator.create();
    const options = optionsOf(await startRecovery(first));
    await issue();
    const before = await accessOf(ADMIN);
    const done = await call("POST", "/api/auth/register/verify", { credential: await key.register(options), recovery: first });
    expect(done.status).toBe(400);
    expect(done.setCookie).toBe("");
    expect(await accessOf(ADMIN)).toEqual(before);
    expect((await signIn(admin.key)).status).toBe(200);
  });

  it("keeps old access after a failed recovery", async () => {
    const { admin } = await team();
    const recovery = await issue();
    const before = await accessOf(ADMIN);
    const key = await Authenticator.create();
    const options = optionsOf(await startRecovery(recovery));
    const bad = await call("POST", "/api/auth/register/verify", {
      credential: await key.register(options, ORIGIN, { rpId: "evil.test" }),
      recovery,
    });
    expect(bad.status).toBe(400);
    expect(await accessOf(ADMIN)).toEqual(before);
    expect((await call("GET", "/api/state", undefined, admin.cookie)).status).toBe(200);
  });

  it("can't be finished by naming a passkey that already exists", async () => {
    const { admin } = await team();
    const recovery = await issue();
    const options = optionsOf(await startRecovery(recovery));
    await issue(); // the link is gone, so the insert below would be skipped
    const before = await accessOf(ADMIN);
    const replayed = await call("POST", "/api/auth/register/verify", { credential: await admin.key.register(options), recovery });
    expect(replayed.status).toBe(409);
    expect(replayed.setCookie).toBe("");
    expect(await accessOf(ADMIN)).toEqual(before);
  });

  it("doesn't let an old passkey's sign-in finish after a recovery lands", async () => {
    const { admin } = await team();
    const recovery = await issue();
    const key = await Authenticator.create();
    const recoveryOptions = optionsOf(await startRecovery(recovery));
    const recoveryCredential = await key.register(recoveryOptions);
    // The recovery commits after the old passkey's signature was checked, before its session is written.
    const real = db;
    let landRecovery = false;
    db = {
      all: async (sql, params) => {
        if (sql.startsWith("SELECT email, public_key")) landRecovery = true;
        return real.all(sql, params);
      },
      batch: async (statements) => {
        if (landRecovery) {
          landRecovery = false;
          db = real;
          const done = await call("POST", "/api/auth/register/verify", { credential: recoveryCredential, recovery });
          expect(done.status).toBe(200);
        }
        return real.batch(statements);
      },
    };
    app = readingEverything(createConstellation)({
      db,
      snapshots: memorySnapshots(),
      identity: passkeys({ origin: ORIGIN }),
      admins: [ADMIN, SECOND_ADMIN],
    });
    const late = await signIn(admin.key);
    expect(late.status).toBe(401);
    expect(late.setCookie).toBe("");
  });

  it("doesn't let a sign-in link finish after a recovery lands", async () => {
    const { admin } = await team();
    const recovery = await issue();
    const key = await Authenticator.create();
    const recoveryCredential = await key.register(optionsOf(await startRecovery(recovery)));
    const other = await Authenticator.create();
    const linkOptions = optionsOf(await call("POST", "/api/auth/register/options", { token: admin.link }));
    // The link's passkey is written first; the recovery lands before that sign-in's session is.
    const real = db;
    let passkeyWritten = false;
    let landed = false;
    db = {
      all: (sql, params) => real.all(sql, params),
      batch: async (statements) => {
        if (passkeyWritten && !landed) {
          landed = true;
          db = real;
          const done = await call("POST", "/api/auth/register/verify", { credential: recoveryCredential, recovery });
          expect(done.status).toBe(200);
        }
        if (statements[0]?.sql.startsWith("INSERT INTO passkeys")) passkeyWritten = true;
        return real.batch(statements);
      },
    };
    app = readingEverything(createConstellation)({
      db,
      snapshots: memorySnapshots(),
      identity: passkeys({ origin: ORIGIN }),
      admins: [ADMIN, SECOND_ADMIN],
    });
    const late = await call("POST", "/api/auth/register/verify", { credential: await other.register(linkOptions), token: admin.link });
    expect(late.status).toBe(401);
    expect(late.setCookie).toBe("");
    expect((await signIn(other)).status).toBe(401);
    expect((await signIn(key)).status).toBe(200);
  });

  it("is kept apart from setup and invite links", async () => {
    const { admin } = await team();
    const recovery = await issue();
    expect((await call("POST", "/api/auth/register/options", { token: recovery })).status).toBe(400);
    expect((await startRecovery(admin.link)).status).toBe(400);
    expect((await call("POST", "/api/auth/register/options", { token: admin.link, recovery })).status).toBe(400);

    const key = await Authenticator.create();
    const options = optionsOf(await startRecovery(recovery));
    expect((await call("POST", "/api/auth/register/verify", { credential: await key.register(options) })).status).toBe(400);
    const link = optionsOf(await call("POST", "/api/auth/register/options", { token: admin.link }));
    expect((await call("POST", "/api/auth/register/verify", { credential: await key.register(link), recovery })).status).toBe(400);

    expect((await call("POST", "/api/auth/recover", { email: ADMIN })).status).toBe(404);
    expect((await call("GET", "/api/auth/recover")).status).toBe(404);
    expect((await call("GET", "/api/auth/status")).body).toEqual({ setup: false });
  });

  it("records who made and used the link, never the link itself", async () => {
    const dir = mkdtempSync(join(tmpdir(), "constellation-recover-"));
    try {
      db = sqlite(join(dir, "constellation.sqlite"));
      app = readingEverything(createConstellation)({
        db,
        snapshots: memorySnapshots(),
        identity: passkeys({ origin: ORIGIN }),
        admins: [ADMIN, SECOND_ADMIN],
      });
      await setUp();
      const out: string[] = [];
      const err: string[] = [];
      const io = {
        env: { ADMINS: `${ADMIN},${SECOND_ADMIN}`, ORIGIN, DATA_DIR: dir },
        cwd: dir,
        interactive: true,
        out: (text: string) => out.push(text),
        err: (text: string) => err.push(text),
      };
      expect(await runRecover([ADMIN], io)).toBe(0);
      const recovery = String(/#recover=([\w-]+)/.exec(out.join("\n"))?.[1]);
      const hash = String((await rows("recovery_links"))[0]?.hash);
      expect(out.join("\n").split(recovery)).toHaveLength(2);
      expect(err).toEqual([]);
      expect((await recover(recovery)).done.status).toBe(200);

      const events = await rows("events", "type = 'people'");
      expect(events.map((e) => e.title)).toEqual(
        expect.arrayContaining([`The server operator made a recovery link for ${ADMIN}`, "Inger recovered access with a recovery link"]),
      );
      expect(events.find((e) => String(e.title).startsWith("The server operator"))?.detail).toContain("Run on the server as");
      const everything = JSON.stringify(
        await Promise.all(
          (await db.all("SELECT name FROM sqlite_master WHERE type = 'table'")).map((t) => db.all(`SELECT * FROM ${String(t.name)}`)),
        ),
      );
      expect(everything).not.toContain(recovery);
      expect(everything).not.toContain(hash);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("recover command", () => {
    const io = (dir: string, env: Record<string, string> = {}, interactive = true) => {
      const out: string[] = [];
      const err: string[] = [];
      return {
        out,
        err,
        io: {
          env: { ADMINS: ADMIN, ORIGIN, DATA_DIR: dir, ...env },
          cwd: dir,
          interactive,
          out: (text: string) => out.push(text),
          err: (text: string) => err.push(text),
        },
      };
    };
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "constellation-recover-"));
      return () => rmSync(dir, { recursive: true, force: true });
    });

    it("refuses without an interactive terminal, with no override, and changes nothing", async () => {
      const database = join(dir, "constellation.sqlite");
      for (const args of [[ADMIN], [ADMIN, "--force"], ["--yes", ADMIN]]) {
        const run = io(dir, { CI: "", FORCE_TTY: "1" }, false);
        expect(await runRecover(args, run.io)).toBe(1);
        expect(run.err.join("")).toContain("interactive terminal");
        expect(run.out).toEqual([]);
      }
      expect(existsSync(database)).toBe(false);

      sqlite(database); // an existing database stays untouched too
      const help = io(dir, {}, false);
      expect(await runRecover(["--help"], help.io)).toBe(0);
      expect(help.out.join("")).toMatch(/^Usage: polystella-constellation recover/);
      const refused = io(dir, {}, false);
      expect(await runRecover([ADMIN], refused.io)).toBe(1);
      expect(await sqlite(database).all("SELECT name FROM sqlite_master WHERE type = 'table'")).toEqual([]);
    });

    it("refuses from the built bin when its output is piped", () => {
      const cli = fileURLToPath(new URL("../dist/node/cli.js", import.meta.url));
      const result = spawnSync(process.execPath, [cli, "recover", ADMIN], { encoding: "utf8", cwd: dir });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("interactive terminal");
      expect(existsSync(join(dir, "data"))).toBe(false);
      const help = spawnSync(process.execPath, [cli, "recover", "--help"], { encoding: "utf8", cwd: dir });
      expect(help.status).toBe(0);
    });

    it("explains a missing database, Access sign-in, a non-admin and bad arguments", async () => {
      const missing = io(join(dir, "nowhere"));
      expect(await runRecover([ADMIN], missing.io)).toBe(1);
      expect(missing.err.join("")).toContain("No Constellation database");
      expect(existsSync(join(dir, "nowhere"))).toBe(false);

      const access = io(dir, { SIGN_IN: "access" });
      expect(await runRecover([ADMIN], access.io)).toBe(1);
      expect(access.err.join("")).toContain("passkey sign-in");

      sqlite(join(dir, "constellation.sqlite"));
      const stranger = io(dir);
      expect(await runRecover([OTHER], stranger.io)).toBe(1);
      expect(stranger.err.join("")).toContain("isn't in ADMINS");
      for (const args of [[], [ADMIN, SECOND_ADMIN], ["--email"]]) expect(await runRecover(args, io(dir).io)).toBe(1);
    });

    it("reads .env in the app's folder, with the environment winning", async () => {
      mkdirSync(join(dir, "data"));
      sqlite(join(dir, "data", "constellation.sqlite"));
      writeFileSync(join(dir, ".env"), `ADMINS=${ADMIN}\nORIGIN=https://from-dotenv.test\n`);
      const run = io(dir, { ORIGIN: "https://from-env.test" });
      delete (run.io.env as Record<string, string | undefined>).DATA_DIR;
      delete (run.io.env as Record<string, string | undefined>).ADMINS;
      expect(await runRecover([ADMIN], run.io)).toBe(0);
      expect(run.out.join("")).toContain("https://from-env.test/#recover=");
    });

    it("waits for a running app's write instead of failing", async () => {
      const database = join(dir, "constellation.sqlite");
      await migrate(sqlite(database));
      const holder = spawn(
        process.execPath,
        [
          "-e",
          `const { DatabaseSync } = require("node:sqlite");
           const db = new DatabaseSync(${JSON.stringify(database)});
           db.exec("BEGIN IMMEDIATE");
           console.log("locked");
           setTimeout(() => { db.exec("COMMIT"); }, 500);`,
        ],
        { stdio: ["ignore", "pipe", "inherit"] },
      );
      const exited = new Promise((resolve) => holder.once("exit", resolve));
      await new Promise<void>((resolve) => holder.stdout.once("data", () => resolve()));
      const run = io(dir);
      expect(await runRecover([ADMIN], run.io)).toBe(0);
      await exited;
    });
  });
});
