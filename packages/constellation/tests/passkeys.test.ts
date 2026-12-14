import { beforeEach, describe, expect, it } from "vitest";

import { sqlite } from "../src/node/index.js";
import { type SqlDatabase, createConstellation, memorySnapshots, passkeys } from "../src/server/index.js";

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

  static async createRsa() {
    const algorithm = { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" };
    return new Authenticator(await crypto.subtle.generateKey(algorithm, true, ["sign", "verify"]), true);
  }

  private async coseKey() {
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
        [-2, raw.slice(1, 33)],
        [-3, raw.slice(33)],
      ]),
    );
  }

  /** `flags` and `rpId` let tests send what a broken or hostile authenticator would. */
  async register(options: Options, origin = ORIGIN, { flags = 0x45, rpId = options.rp?.id ?? "", authId = this.id } = {}) {
    const coseKey = await this.coseKey();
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
  app = createConstellation({ db, snapshots: memorySnapshots(), identity: passkeys({ origin }), admins: [ADMIN, SECOND_ADMIN] });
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

  it("removes access and signs out", async () => {
    const admin = await setUp();
    const roberta = await invite(admin.cookie, "roberta@example.com", "Roberta");
    expect((await call("POST", "/api/auth/revoke", { email: ADMIN }, roberta.cookie)).status).toBe(403);
    expect((await call("POST", "/api/auth/revoke", { email: ADMIN }, admin.cookie)).status).toBe(400);

    const revoked = await call("POST", "/api/auth/revoke", { email: "roberta@example.com" }, admin.cookie);
    expect(revoked.status).toBe(200);
    expect(revoked.body.events).toContainEqual(expect.objectContaining({ title: "Inger removed roberta@example.com's access" }));
    expect((await call("GET", "/api/state", undefined, roberta.cookie)).status).toBe(401);
    expect((await signIn(roberta.key)).status).toBe(401);

    const out = await call("POST", "/api/auth/sign-out", {}, admin.cookie);
    expect(out.setCookie).toContain("Max-Age=0");
    expect((await call("GET", "/api/state", undefined, admin.cookie)).status).toBe(401);
  });

  it("uses a plain cookie on http://localhost", async () => {
    makeApp("http://localhost:8787");
    const key = await Authenticator.create();
    const options = optionsOf(await call("POST", "/api/auth/register/options", { email: ADMIN }));
    const done = await call("POST", "/api/auth/register/verify", { credential: await key.register(options, "http://localhost:8787") });
    expect(done.setCookie).toMatch(/^constellation-session=[\w-]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000$/);
  });

  it("stays off with an external sign-in", async () => {
    app = createConstellation({ db: sqlite(), snapshots: memorySnapshots(), identity: async () => ({ email: ADMIN }), admins: [ADMIN] });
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
      { email: "roberta@example.com", name: "Roberta", grants: [{ site: "*", locale: "*" }] },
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
