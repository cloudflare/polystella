// Web APIs only: tests/sign-in.test.ts runs this on the source with SQLite, and tests/workerd/sign-in.test.ts on the built
// package with D1 and R2.
//
// What registering a passkey, signing in and signing out refuse, with which code, and what is used up or stored by then. The
// passkeys sign for real.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import openapi from "../../openapi.json" with { type: "json" };
import type { Constellation, SqlDatabase } from "../../src/server/index.js";
import type { RefusalCode } from "../../src/server/refusals.js";
import { sha256 } from "../../src/sha256.js";
import workspace from "../../workspace-openapi.json" with { type: "json" };
import { Authenticator, type Options, encode } from "./authenticator.js";
import { conforming } from "./conforming.js";
import { ADMIN, type Answered, type Harness, NOBODY, ORIGIN, type RouteHost, harness } from "./route-harness.js";
import { SIGN_IN_ONLY } from "./saves.js";

type Body = Record<string, unknown>;
type Credential = Awaited<ReturnType<Authenticator["register"]>> | Awaited<ReturnType<Authenticator["signIn"]>>;

const LEAD = "lead@example.com";
const COOKIE = "__Host-constellation-session";
const PAST = "2000-01-01T00:00:00.000Z";
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const OPEN = ["register/options", "register/verify", "sign-in/options", "sign-in/verify", "sign-out"];

const LINK = "This sign-in link has expired or was already used. Ask an admin for a new one.";
const RECOVERY = "This recovery link has expired, was already used or was replaced by a newer one. Ask the server operator for a new one.";
const UNVERIFIED = "Couldn't verify this passkey. Try again.";
const LATE = "This sign-in took too long or was already used. Try again.";
const REGISTERED = "This passkey is already registered. Sign in with it instead.";
const REMOVED = "Your access was removed";
const ELSEWHERE = `Passkeys only work at ${ORIGIN}. Open Constellation there.`;
const BOTH = "Send a sign-in link or a recovery link, not both";

/** A request that has to be refused. Without `challenge`, its refusal says nothing about one. */
interface Case {
  name: string;
  send: () => Promise<[path: string, body: unknown, raw?: { body?: string; type?: string }]>;
  says: readonly [status: number, code: RefusalCode, error: string];
  /** Whether the challenge it was sent with is used up, so that the same request again is refused for that. */
  challenge?: "used" | "kept";
}

export function defineSignInScenario(host: RouteHost, where: string): void {
  const checked: RouteHost = { ...host, createConstellation: conforming(host.createConstellation, "workspace") };
  describe(`signing in ${where}`, () => {
    let h: Harness;
    let app: Constellation;
    /** Every key, link, challenge, session and signature the tests made. None may be seen again outside its one answer. */
    let secrets = new Set<string>();
    /** All that was logged, printed, or answered as an error. */
    let seen: string[] = [];
    /** Runs around every query and write, with its number since it was set. */
    let around: ((run: () => Promise<unknown>, number: number, sql: string, params: unknown) => Promise<unknown>) | undefined;
    let calls = 0;

    async function ask(
      name: string,
      body?: unknown,
      cookie?: string,
      { raw, type = "application/json", on = app }: { raw?: string | undefined; type?: string | undefined; on?: Constellation } = {},
    ): Promise<Answered & { session: string }> {
      const headers: Record<string, string> = { ...(cookie ? { cookie: `${COOKIE}=${cookie}` } : {}) };
      const path = name.startsWith("/") ? name : `/api/auth/${name}`;
      const sent = { method: "POST", path, headers: { ...headers, "content-type": type }, body: raw ?? JSON.stringify(body) };
      const answer = await h.ask(on, body === undefined ? { path, headers } : sent);
      const session = new RegExp(`${COOKIE}=([\\w-]+)`).exec(answer.headers.get("set-cookie") ?? "")?.[1] ?? "";
      const { options, url, secret, key } = answer.body as {
        options?: Options;
        url?: string;
        secret?: string;
        key?: { secret: string };
      };
      for (const made of [options?.challenge, url?.split("#sign-in=")[1], secret, key?.secret, session]) if (made) secrets.add(made);
      seen.push(JSON.stringify(h.records), ...(answer.status >= 400 || name === "/api/overview" ? [answer.text] : []));
      return { ...answer, session };
    }
    async function must(name: string, body?: unknown, cookie?: string) {
      const answer = await ask(name, body, cookie);
      expect(answer.status, `${name} ${answer.text.slice(0, 300)}`).toBe(200);
      return answer;
    }

    const optionsFor = async (start: Body) => (await must("register/options", start)).body.options as Options;
    const challenge = async () => (await must("sign-in/options", {})).body.options as Options;
    const signing = (credential: Credential) => {
      for (const part of Object.values(credential.response)) secrets.add(part);
      return credential;
    };
    const signed = async (device: Authenticator, how: Parameters<Authenticator["signIn"]>[1] = {}) => ({
      credential: signing(await device.signIn(await challenge(), { origin: ORIGIN, ...how })),
    });
    type Made = { device: Authenticator; session: string };
    /** A passkey for whoever `start` is about, signed in with it. */
    async function registered(start: Body = { email: ADMIN }, device?: Authenticator): Promise<Made> {
      const key = device ?? (await Authenticator.create());
      const credential = signing(await key.register(await optionsFor(start), ORIGIN));
      const { email: _email, ...link } = start;
      return { device: key, session: (await must("register/verify", { credential, ...link })).session };
    }
    const linkFor = async (email: string, session: string) => {
      const { url } = (await must("links", { email }, session)).body;
      return String(url).split("#sign-in=")[1] as string;
    };
    /** As `recover` makes one on the server, where a newer one replaces it. */
    async function recoveryFor(email: string): Promise<string> {
      const recovery = crypto.randomUUID();
      secrets.add(recovery);
      await h.db.batch([
        { sql: "DELETE FROM recovery_links WHERE email = ?", params: [email] },
        {
          sql: "INSERT INTO recovery_links (hash, email, expires_at) VALUES (?, ?, '2999-01-01T00:00:00.000Z')",
          params: [await sha256(recovery), email],
        },
      ]);
      return recovery;
    }
    const expire = (table: string) => h.db.batch([{ sql: `UPDATE ${table} SET expires_at = ?`, params: [PAST] }]);
    const sessions = async () => (await h.db.all("SELECT hash FROM sessions ORDER BY hash")).map(({ hash }) => String(hash));
    /** Runs `during` once, right before the query or write whose SQL has `text`. */
    const beforeRunning = (text: string, during: () => Promise<unknown>) => {
      around = async (run, _number, sql) => {
        if (sql.includes(text)) {
          around = undefined;
          await during();
        }
        return run();
      };
    };
    const removeAccess = (email: string) =>
      h.db.batch(["passkeys", "sessions"].map((table) => ({ sql: `DELETE FROM ${table} WHERE email = ?`, params: [email] })));

    beforeAll(() => {
      h = harness(checked);
      const db: SqlDatabase = h.recording({
        all: (sql, params) => (around ? (around(() => h.db.all(sql, params), ++calls, sql, params) as never) : h.db.all(sql, params)),
        batch: (statements) => {
          const sql = statements.map((statement) => statement.sql).join("; ");
          const run = () => h.db.batch(statements);
          return around
            ? (around(
                run,
                ++calls,
                sql,
                statements.map(({ params }) => params),
              ) as never)
            : run();
        },
      });
      app = h.app({ db, admins: [ADMIN, LEAD], identity: host.passkeys({ origin: ORIGIN }) });
    });

    beforeEach(async () => {
      [secrets, seen, around, calls] = [new Set(), [], undefined, 0];
      vi.spyOn(console, "error").mockImplementation((...printed) => void seen.push(printed.join(" ")));
      await must("status");
      const tables = ["passkeys", "sessions", "challenges", "sign_in_links", "recovery_links", "people", "events", "credentials"];
      await h.db.batch(tables.map((table) => ({ sql: `DELETE FROM ${table}` })));
    });

    afterEach(async () => {
      around = undefined;
      vi.restoreAllMocks();
      const events = JSON.stringify(await h.db.all("SELECT * FROM events"));
      const kept = JSON.stringify(
        await Promise.all(
          ["people", "sessions", "sign_in_links", "recovery_links", "credentials"].map((t) => h.db.all(`SELECT * FROM ${t}`)),
        ),
      );
      const documents = JSON.stringify([openapi, workspace]);
      for (const secret of secrets) {
        expect(events, "an activity entry has a secret").not.toContain(secret);
        expect(documents, "a document has a secret").not.toContain(secret);
        expect(kept, "a secret is stored as it is").not.toContain(secret);
        expect(seen.join("\n"), "a log record, error or overview has a secret").not.toContain(secret);
      }
    });

    const INVALID = (error: string) => [400, "INVALID_REQUEST", error] as const;
    const REPLACED = (credential: Credential, response: Partial<Record<string, unknown>>) => ({
      ...credential,
      response: { ...credential.response, ...response },
    });
    const b64 = (text: string) =>
      btoa(String.fromCharCode(...encode(text)))
        .replace(/=+$/, "")
        .replaceAll("+", "-")
        .replaceAll("/", "_");

    /** A first admin's registration, as `change` makes it. */
    const setup =
      (
        change: (credential: Credential) => Body | Promise<Body>,
        how: Parameters<Authenticator["register"]>[2] = {},
        origin = ORIGIN,
      ): Case["send"] =>
      async () => {
        const credential = signing(await (await Authenticator.create()).register(await optionsFor({ email: ADMIN }), origin, how));
        return ["register/verify", await change(credential)];
      };
    /** A sign-in with the first admin's passkey, as `change` makes it. */
    const signIn =
      (how: Parameters<Authenticator["signIn"]>[1] = {}, change: (credential: Credential) => Body = (credential) => ({ credential })) =>
      async (): Promise<[string, unknown]> => {
        const { device } = await registered();
        return ["sign-in/verify", change((await signed(device, how)).credential)];
      };

    const BODIES: Case[] = OPEN.flatMap((path): Case[] => [
      {
        name: `${path}: not JSON`,
        send: async () => [path, {}, { type: "text/plain" }],
        says: [415, "UNSUPPORTED_MEDIA_TYPE", "Send JSON"],
      },
      { name: `${path}: broken JSON`, send: async () => [path, {}, { body: "{" }], says: INVALID("The body is not valid JSON") },
      { name: `${path}: a list`, send: async () => [path, []], says: INVALID("body must be an object") },
      {
        name: `${path}: too large`,
        send: async () => [path, {}, { body: "{}".padEnd(MAX_BODY_BYTES + 1) }],
        says: [413, "REQUEST_TOO_LARGE", `The request has more than ${MAX_BODY_BYTES} bytes. Send less at a time`],
      },
    ]);
    const STARTS: Case[] = [
      { name: "both links", send: async () => ["register/options", { token: "a", recovery: "b" }], says: INVALID(BOTH) },
      {
        name: "a recovery link that isn't text",
        send: async () => ["register/options", { recovery: 1 }],
        says: INVALID("recovery must be a string of at most 200 characters"),
      },
      {
        name: "a sign-in link that is too long",
        send: async () => ["register/options", { token: "x".repeat(201) }],
        says: INVALID("token must be a string of at most 200 characters"),
      },
      {
        name: "no email",
        send: async () => ["register/options", {}],
        says: INVALID("email must be a string of at most 320 characters"),
      },
      {
        name: "an email without @",
        send: async () => ["register/options", { email: "inger" }],
        says: INVALID("email must be an email address"),
      },
      {
        name: "a name that isn't text",
        send: async () => ["register/options", { email: ADMIN, name: 1 }],
        says: INVALID("name must be a string of at most 200 characters"),
      },
      { name: "a sign-in link nobody made", send: async () => ["register/options", { token: "nope" }], says: [400, "LINK_GONE", LINK] },
      {
        name: "an expired sign-in link",
        async send() {
          const token = await linkFor(NOBODY, (await registered()).session);
          await expire("sign_in_links");
          return ["register/options", { token }];
        },
        says: [400, "LINK_GONE", LINK],
      },
      {
        name: "a used sign-in link",
        async send() {
          const token = await linkFor(NOBODY, (await registered()).session);
          await registered({ token });
          return ["register/options", { token }];
        },
        says: [400, "LINK_GONE", LINK],
      },
      {
        name: "a recovery link nobody made",
        send: async () => ["register/options", { recovery: "nope" }],
        says: [400, "LINK_GONE", RECOVERY],
      },
      {
        name: "a replaced recovery link",
        async send() {
          const recovery = await recoveryFor(ADMIN);
          await recoveryFor(ADMIN);
          return ["register/options", { recovery }];
        },
        says: [400, "LINK_GONE", RECOVERY],
      },
      {
        name: "a recovery link of someone who is no admin any more",
        send: async () => ["register/options", { recovery: await recoveryFor(NOBODY) }],
        says: [400, "LINK_GONE", RECOVERY],
      },
      {
        name: "another email than an admin's",
        send: async () => ["register/options", { email: NOBODY }],
        says: [403, "ADMIN_EMAIL_NEEDED", "Use the email of one of the admins set on the server"],
      },
      {
        name: "a first admin where there is one",
        send: async () => (await registered(), ["register/options", { email: LEAD }]),
        says: [409, "ALREADY_SET_UP", "Constellation is already set up. Sign in instead."],
      },
      ...(["register/options", "sign-in/options"] as const).map((path): Case => ({
        name: `too many at once: ${path}`,
        async send() {
          await h.db.batch([
            {
              sql: `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10000)
                      INSERT INTO challenges (challenge, purpose, expires_at) SELECT 'many-' || i, ?, '2999-01-01T00:00:00.000Z' FROM n`,
              params: [path === "sign-in/options" ? "sign-in" : "setup"],
            },
          ]);
          return [path, { email: ADMIN }];
        },
        says: [429, "TOO_MANY_SIGN_INS", "Too many sign-ins at once. Try again in a few minutes."],
      })),
    ];
    const REGISTRATIONS: Case[] = [
      { name: "no passkey", send: async () => ["register/verify", {}], says: INVALID("credential must be an object") },
      {
        name: "client data that isn't base64url",
        send: setup((credential) => ({ credential: REPLACED(credential, { clientDataJSON: "?!" }) })),
        says: INVALID("credential.response.clientDataJSON must be base64url"),
        challenge: "kept",
      },
      {
        name: "client data of something else",
        send: setup((credential) => ({ credential: REPLACED(credential, { clientDataJSON: b64("{}") }) })),
        says: [400, "PASSKEY_NOT_VERIFIED", UNVERIFIED],
        challenge: "kept",
      },
      {
        name: "a registration at another address",
        send: setup((credential) => ({ credential }), {}, "https://evil.test"),
        says: INVALID(ELSEWHERE),
        challenge: "kept",
      },
      {
        name: "a registration with both links",
        send: setup((credential) => ({ credential, token: "a", recovery: "b" })),
        says: INVALID(BOTH),
        challenge: "kept",
      },
      {
        name: "a challenge nobody was given",
        async send() {
          const credential = signing(
            await (await Authenticator.create()).register({ challenge: "bm9wZQ", rp: { id: "constellation.test" } }, ORIGIN),
          );
          return ["register/verify", { credential }];
        },
        says: [400, "CHALLENGE_GONE", LATE],
      },
      {
        name: "an expired challenge",
        send: setup(async (credential) => (await expire("challenges"), { credential })),
        says: [400, "CHALLENGE_GONE", LATE],
      },
      {
        name: "a challenge for signing in",
        async send() {
          const credential = signing(
            await (await Authenticator.create()).register(await challenge(), ORIGIN, { rpId: "constellation.test" }),
          );
          return ["register/verify", { credential }];
        },
        says: [400, "CHALLENGE_GONE", LATE],
        challenge: "used",
      },
      {
        name: "another link than the options were for",
        async send() {
          const { session } = await registered();
          const [mine, other] = [await linkFor(NOBODY, session), await linkFor(LEAD, session)];
          const credential = signing(await (await Authenticator.create()).register(await optionsFor({ token: mine }), ORIGIN));
          return ["register/verify", { credential, token: other }];
        },
        says: [400, "PASSKEY_NOT_VERIFIED", UNVERIFIED],
        challenge: "used",
      },
      {
        name: "an attestation that isn't base64url",
        send: setup((credential) => ({ credential: REPLACED(credential, { attestationObject: "?!" }) })),
        says: INVALID("credential.response.attestationObject must be base64url"),
        challenge: "used",
      },
      {
        name: "an attestation of nothing",
        send: setup((credential) => ({ credential: REPLACED(credential, { attestationObject: "AAAA" }) })),
        says: [400, "PASSKEY_NOT_VERIFIED", UNVERIFIED],
        challenge: "used",
      },
      ...[{ rpId: "evil.test" }, { flags: 0x44 }, { authId: new Uint8Array(16) }].map((how): Case => ({
        name: `a registration with a wrong ${Object.keys(how).join()}`,
        send: setup((credential) => ({ credential }), how),
        says: [400, "PASSKEY_NOT_VERIFIED", UNVERIFIED],
        challenge: "used",
      })),
      {
        name: "a kind of key that isn't supported",
        send: setup((credential) => ({ credential }), { longX: true }),
        says: INVALID("This passkey uses a kind of key Constellation doesn't support. Try another device or password manager."),
        challenge: "used",
      },
      {
        name: "a name that is too long",
        send: setup((credential) => ({ credential, name: "x".repeat(201) })),
        says: INVALID("name must be a string of at most 200 characters"),
        challenge: "used",
      },
      {
        name: "a passkey that is already registered",
        async send() {
          const { device, session } = await registered();
          const token = await linkFor(NOBODY, session);
          return ["register/verify", { credential: signing(await device.register(await optionsFor({ token }), ORIGIN)), token }];
        },
        says: [409, "PASSKEY_ALREADY_REGISTERED", REGISTERED],
        challenge: "used",
      },
      {
        name: "a passkey that someone registers at the same moment",
        async send() {
          const { session } = await registered();
          const [device, token] = [await Authenticator.create(), await linkFor(NOBODY, session)];
          const credential = signing(await device.register(await optionsFor({ token }), ORIGIN));
          beforeRunning("INSERT INTO passkeys", () =>
            h.db.batch([
              {
                sql: "INSERT INTO passkeys (id, email, public_key, algorithm, counter, created_at) VALUES (?, ?, '', -7, 0, '')",
                params: [credential.id, LEAD],
              },
            ]),
          );
          return ["register/verify", { credential, token }];
        },
        says: [409, "PASSKEY_ALREADY_REGISTERED", REGISTERED],
        challenge: "used",
      },
      {
        name: "a sign-in link that ends before the passkey is sent",
        async send() {
          const token = await linkFor(NOBODY, (await registered()).session);
          const credential = signing(await (await Authenticator.create()).register(await optionsFor({ token }), ORIGIN));
          await expire("sign_in_links");
          return ["register/verify", { credential, token }];
        },
        says: [400, "LINK_GONE", LINK],
        challenge: "used",
      },
      {
        name: "a recovery link that is replaced before the passkey is sent",
        async send() {
          const recovery = await recoveryFor(ADMIN);
          const credential = signing(await (await Authenticator.create()).register(await optionsFor({ recovery }), ORIGIN));
          await recoveryFor(ADMIN);
          return ["register/verify", { credential, recovery }];
        },
        says: [400, "LINK_GONE", RECOVERY],
        challenge: "used",
      },
      {
        name: "a first admin who is the second to finish",
        send: setup(async (credential) => (await registered({ email: LEAD }), { credential })),
        says: [409, "ALREADY_SET_UP", "Someone else finished setting up first. Sign in instead."],
        challenge: "used",
      },
      {
        name: "a registration whose access is removed before it ends",
        send: setup((credential) => (beforeRunning("INSERT INTO sessions", () => removeAccess(ADMIN)), { credential })),
        says: [401, "PASSKEY_NOT_REGISTERED", REMOVED],
        challenge: "used",
      },
    ];
    const SIGN_INS: Case[] = [
      { name: "no passkey", send: async () => ["sign-in/verify", {}], says: INVALID("credential must be an object") },
      {
        name: "a sign-in at another address",
        send: signIn({ origin: "https://evil.test" }),
        says: INVALID(ELSEWHERE),
        challenge: "kept",
      },
      {
        name: "a sign-in inside another site",
        send: signIn({ crossOrigin: true }),
        says: [400, "PASSKEY_NOT_VERIFIED", UNVERIFIED],
        challenge: "kept",
      },
      {
        name: "an expired challenge",
        async send() {
          const sent = await signIn()();
          await expire("challenges");
          return sent;
        },
        says: [400, "CHALLENGE_GONE", LATE],
      },
      {
        name: "a used challenge",
        async send() {
          const [path, body] = await signIn()();
          await must(path, body);
          return [path, body];
        },
        says: [400, "CHALLENGE_GONE", LATE],
      },
      {
        name: "a passkey without an id",
        send: signIn({}, ({ id: _id, ...credential }) => ({ credential })),
        says: INVALID("credential.id must be a string of at most 1000 characters"),
        challenge: "used",
      },
      ...["authenticatorData", "signature"].map((field): Case => ({
        name: `a sign-in whose ${field} isn't base64url`,
        send: signIn({}, (credential) => ({ credential: REPLACED(credential, { [field]: "?!" }) })),
        says: INVALID(`credential.response.${field} must be base64url`),
        challenge: "used",
      })),
      {
        name: "a sign-in with no authenticator data",
        send: signIn({}, (credential) => ({ credential: REPLACED(credential, { authenticatorData: "" }) })),
        says: [401, "PASSKEY_NOT_VERIFIED", UNVERIFIED],
        challenge: "used",
      },
      ...[{ tamper: true }, { rpId: "evil.test" }, { flags: 0x04 }].map((how): Case => ({
        name: `a sign-in with a wrong ${Object.keys(how).join()}`,
        send: signIn(how),
        says: [401, "PASSKEY_NOT_VERIFIED", UNVERIFIED],
        challenge: "used",
      })),
      {
        name: "a counter that goes back",
        async send() {
          const { device } = await registered();
          await must("sign-in/verify", await signed(device, { counter: 5 }));
          return ["sign-in/verify", await signed(device, { counter: 5 })];
        },
        says: [401, "PASSKEY_NOT_VERIFIED", UNVERIFIED],
        challenge: "used",
      },
      {
        name: "a passkey nobody registered",
        send: async () => (await registered(), ["sign-in/verify", await signed(await Authenticator.create())]),
        says: [401, "PASSKEY_NOT_REGISTERED", "This passkey isn't registered here. Ask an admin for a sign-in link."],
        challenge: "used",
      },
      {
        name: "a sign-in whose access is removed before it ends",
        async send() {
          const sent = await signIn()();
          beforeRunning("INSERT INTO sessions", () => removeAccess(ADMIN));
          return sent;
        },
        says: [401, "PASSKEY_NOT_REGISTERED", REMOVED],
        challenge: "used",
      },
    ];
    const CASES = [...BODIES, ...STARTS, ...REGISTRATIONS, ...SIGN_INS];

    describe("is refused, with no new session, no cookie and a code", () => {
      it.each(CASES.map((refused, i) => [refused.name, i] as const))("%s", async (_name, i) => {
        const { send, says, challenge } = CASES[i] as Case;
        const [path, body, raw] = await send();
        const before = await sessions();
        const again = () => ask(path, body, undefined, { raw: raw?.body, type: raw?.type });
        const answer = await again();
        expect([answer.status, answer.body.code, answer.body.error]).toEqual(says);
        expect([...answer.headers.keys()].sort()).toEqual(["cache-control", "content-type", "x-request-id"]);
        expect((await sessions()).filter((hash) => !before.includes(hash))).toEqual([]);
        if (!challenge) return;
        // The sentence doesn't say it, so the document does: new options are needed, or not.
        const second = await again();
        expect(second.body.code === "CHALLENGE_GONE", second.text).toBe(challenge === "used");
        expect(second.headers.has("set-cookie")).toBe(false);
      });

      it("every code there is for it", () => {
        const given = new Set(CASES.map(({ says: [, code] }) => code));
        expect([...given].sort()).toEqual([...SIGN_IN_ONLY, "INVALID_REQUEST", "REQUEST_TOO_LARGE", "UNSUPPORTED_MEDIA_TYPE"].sort());
      });

      it("the same code for the same status and sentence, so that no code says more than the sentence does", async () => {
        const codes = new Map<string, unknown>();
        for (const { name, send } of CASES) {
          around = undefined;
          await h.db.batch(["passkeys", "sessions", "challenges", "people"].map((table) => ({ sql: `DELETE FROM ${table}` })));
          const [path, body, raw] = await send();
          const { status, body: answer } = await ask(path, body, undefined, { raw: raw?.body, type: raw?.type });
          const said = `${status} ${String(answer.error)}`;
          expect(codes.get(said) ?? answer.code, `${name}: ${said}`).toBe(answer.code);
          codes.set(said, answer.code);
        }
        expect(codes.size).toBeGreaterThan(25);
      });
    });

    describe("checks a passkey once, where it belongs", () => {
      it("takes the right address after the wrong one was refused, with the same challenge", async () => {
        const { device } = await registered();
        const options = await challenge();
        const at = async (origin: string) => ({ credential: signing(await device.signIn(options, { origin })) });
        expect((await ask("sign-in/verify", await at("https://evil.test"))).status).toBe(400);
        await must("sign-in/verify", await at(ORIGIN));
      });

      it("lets one of two same sign-ins through when they are sent at once", async () => {
        const { device } = await registered();
        const body = JSON.stringify(await signed(device));
        const send = () =>
          app.fetch(
            new Request(`${ORIGIN}/api/auth/sign-in/verify`, { method: "POST", headers: { "content-type": "application/json" }, body }),
          );
        const before = await sessions();
        expect((await Promise.all([send(), send(), send()])).map(({ status }) => status).sort()).toEqual([200, 400, 400]);
        expect(await sessions()).toHaveLength(before.length + 1);
      });

      it.each(["DELETE FROM challenges WHERE challenge", "SELECT email, public_key", "UPDATE passkeys", "INSERT INTO sessions"])(
        "leaves no session when access is removed right before: %s",
        async (step) => {
          const body = await signed((await registered()).device);
          beforeRunning(step, () => removeAccess(ADMIN));
          const answer = await ask("sign-in/verify", body);
          expect([answer.status, answer.body.code, answer.headers.has("set-cookie")]).toEqual([401, "PASSKEY_NOT_REGISTERED", false]);
          expect(await sessions()).toEqual([]);
        },
      );

      it("leaves no session when access is removed right after it was stored, before the answer", async () => {
        const body = await signed((await registered()).device);
        const before = await sessions();
        let stored = 0;
        beforeRunning("SELECT 1 FROM sessions WHERE hash", async () => {
          stored = (await sessions()).length - before.length;
          await removeAccess(ADMIN);
        });
        const answer = await ask("sign-in/verify", body);
        expect(stored).toBe(1);
        expect([answer.status, answer.body.code, answer.headers.has("set-cookie")]).toEqual([401, "PASSKEY_NOT_REGISTERED", false]);
        expect(await sessions()).toEqual([]);
      });

      it("signs in with a second passkey of the same person, and with the first one still", async () => {
        const first = await registered();
        const second = await registered({ token: await linkFor(ADMIN, first.session) });
        for (const { device } of [first, second]) {
          const { session } = await must("sign-in/verify", await signed(device));
          expect((await must("/api/overview", undefined, session)).body.me).toMatchObject({ email: ADMIN });
        }
      });
    });

    describe("ends", () => {
      it("the session of the cookie, and no other one of the same person", async () => {
        const { device, session } = await registered();
        const other = (await must("sign-in/verify", await signed(device))).session;
        const out = await must("sign-out", {}, session);
        expect(out.headers.get("set-cookie")).toBe(`${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure`);
        expect((await ask("/api/overview", undefined, session)).body.code).toBe("SIGN_IN_REQUIRED");
        await must("/api/overview", undefined, other);
      });

      it.each([
        ["no cookie", undefined],
        ["a cookie nobody was given", "nope"],
      ])("nothing for %s, with the same answer", async (_name, cookie) => {
        await registered();
        const before = await sessions();
        const out = await must("sign-out", {}, cookie);
        expect([out.body, out.headers.get("set-cookie")]).toEqual([{ ok: true }, expect.stringContaining("Max-Age=0")]);
        expect(await sessions()).toEqual(before);
      });
    });

    describe("has no code for a failure nobody can be sure about", () => {
      /** What works, as a request that is sent once. */
      const WORKS: Record<string, () => Promise<[name: string, body: unknown, cookie?: string]>> = {
        "start to register": async () => ["register/options", { email: ADMIN }],
        "register the first admin": async () => {
          const [name, body] = await setup((credential) => ({ credential }))();
          return [name, body];
        },
        "register with a sign-in link": async () => {
          const token = await linkFor(NOBODY, (await registered()).session);
          const credential = signing(await (await Authenticator.create()).register(await optionsFor({ token }), ORIGIN));
          return ["register/verify", { credential, token }];
        },
        recover: async () => {
          await registered();
          const recovery = await recoveryFor(ADMIN);
          const credential = signing(await (await Authenticator.create()).register(await optionsFor({ recovery }), ORIGIN));
          return ["register/verify", { credential, recovery }];
        },
        "start to sign in": async () => ["sign-in/options", {}],
        "sign in": signIn(),
        "sign out": async () => ["sign-out", {}, (await registered()).session],
      };
      const ERRORS = ["D1_ERROR: Network connection lost.", "D1_ERROR: database or disk is full: SQLITE_FULL"];

      it.each(Object.entries(WORKS))("%s, whichever query or write fails, before or after it was done", async (_name, prepare) => {
        const [name, body, cookie] = await prepare();
        calls = 0;
        around = (run) => run();
        await must(name, body, cookie);
        const steps = calls;
        expect(steps).toBeGreaterThan(0);
        const left = new Set<string>();
        for (let step = 1; step <= steps; step++) {
          for (const [i, moment] of ["before", "after"].entries()) {
            around = undefined;
            await h.db.batch(["passkeys", "sessions", "challenges", "people"].map((table) => ({ sql: `DELETE FROM ${table}` })));
            const [path, sent, as] = await prepare();
            const before = await sessions();
            calls = 0;
            around = async (run, number, _sql, params) => {
              if (number !== step) return run();
              if (moment === "after") await run();
              // As a careless driver would write it, with everything it was sent.
              throw new Error(`${ERRORS[(step + i) % 2]} ${JSON.stringify(params)}`);
            };
            const answer = await ask(path, sent, as);
            around = undefined;
            expect([answer.status, answer.body], `${step} ${moment}`).toEqual([
              500,
              { error: "Something went wrong", requestId: expect.any(String) as string },
            ]);
            expect(answer.headers.has("set-cookie")).toBe(false);
            const now = await sessions();
            if (now.some((hash) => !before.includes(hash))) left.add("a session");
            if (now.length < before.length) left.add("signed out");
          }
        }
        // What the document says of these 500s.
        const may = { "register/verify": ["a session"], "sign-in/verify": ["a session"], "sign-out": ["signed out"] }[name] ?? [];
        expect([...left].filter((what) => name !== "register/verify" || what === "a session")).toEqual(may);
      });

      it("a recovery that fails on another unique value than the passkey's id", async () => {
        const [path, body] = (await WORKS.recover?.()) ?? ["", {}];
        around = (run, _number, sql) =>
          sql.includes("INSERT INTO passkeys")
            ? Promise.reject(new Error("D1_ERROR: UNIQUE constraint failed: events.id: SQLITE_CONSTRAINT"))
            : run();
        const answer = await ask(path, body);
        expect([answer.status, "code" in answer.body]).toEqual([500, false]);
      });

      it("a passkey stored before the answer failed signs in, so a new link isn't needed", async () => {
        const token = await linkFor(NOBODY, (await registered()).session);
        const device = await Authenticator.create();
        const credential = signing(await device.register(await optionsFor({ token }), ORIGIN));
        around = async (run, _number, sql) => {
          const done = await run();
          if (sql.includes("INSERT INTO passkeys")) throw new Error("D1_ERROR: Network connection lost.");
          return done;
        };
        expect((await ask("register/verify", { credential, token })).status).toBe(500);
        around = undefined;
        expect((await ask("register/options", { token })).body.code).toBe("LINK_GONE");
        await must("sign-in/verify", await signed(device));
      });
    });

    it("shows a key, a link and a session once, and nowhere else", async () => {
      const { session } = await registered();
      const made = await must("/api/service-accounts", { name: "Build", grants: [], key: { name: "CI" } }, session);
      const account = `/api/service-accounts/${String(made.body.id)}`;
      const added = await must(`${account}/keys`, { name: "Second" }, session);
      const token = await linkFor(NOBODY, session);
      const theirs = await registered({ token });
      await must(`${account}/credentials/${String(added.body.id)}/revoke`, {}, session);
      // Sent where they don't belong, and refused.
      for (const secret of [String(added.body.secret), token, session]) {
        await ask(`${account}/keys`, { name: secret, expiresAt: secret }, session);
        await ask(`${account}/identities`, { name: "x", subject: `${secret} ` + " " + secret }, session);
        await ask("links", { email: secret }, session);
        await ask("register/options", { token: secret });
        await ask("sign-in/verify", { credential: secret });
      }
      await must("/api/overview", undefined, session);
      await must("revoke", { email: NOBODY }, session);
      await ask("/api/overview", undefined, theirs.session);
      expect(secrets.size).toBeGreaterThan(8);
      expect((await h.db.all("SELECT title FROM events")).length).toBeGreaterThan(4);
    });
  });
}
