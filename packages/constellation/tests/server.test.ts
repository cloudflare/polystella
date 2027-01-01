import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  ALL_LOCALES,
  type ApprovalRequest,
  type ContentSource,
  type Entity,
  type GlossaryFormat,
  type Project,
  builtInFormats,
  deletionImpact,
  previewChanges,
  previewDigest,
  sameScope,
} from "../src/index.js";
import { sqlite } from "../src/node/index.js";
import { sha256 } from "../src/sha256.js";
import { REVOKED } from "../src/server/sql.js";
import { revokeCredential, touchCredential } from "../src/server/store.js";
import { type MachineIdentity, type SignedInUser, type SqlDatabase, createConstellation, memorySnapshots } from "../src/server/index.js";
import {
  BLOG,
  BLOG_DE,
  GLOBAL,
  SHARED_DE,
  asSeenNow,
  at,
  dnt,
  inflection,
  marker,
  rule,
  project,
  term,
  fingerprintOf,
  previewing,
  readingEverything,
  type EverythingAnswer,
} from "./fixtures.js";
import { defineIdentityEmailScenario } from "./scenarios/identity-email.js";

const ADMIN = { email: "inger@example.com", name: "Inger" };
const EDITOR = { email: "roberta@example.com", name: "Roberta" };

let user: SignedInUser | MachineIdentity | null;
let db: SqlDatabase;
let app: ReturnType<typeof createConstellation>;

defineIdentityEmailScenario({ createConstellation, storage: () => ({ db: sqlite(), snapshots: memorySnapshots() }) }, "on Node");

describe("service account keys and machine identities", () => {
  const CLIENT_ID = "e367826f93b8d71185e03fe518aff3b4.access";
  const MACHINE: MachineIdentity = { machine: CLIENT_ID };
  const READ_AND_DRAFT = [{ project: "blog", source: "*", locale: "*", permissions: ["glossary:read", "glossary:draft"] }];
  const stateOf = async () => (await call("GET", "/api/everything")).body as unknown as EverythingAnswer;
  const credentialOf = async (id: string) => (await stateOf()).credentials.find((c) => c.id === id);
  const addKey = async (account: string, body: object = { name: "Second" }) => {
    const answer = await call("POST", `/api/service-accounts/${account}/keys`, body);
    return { status: answer.status, error: answer.body.error, id: String(answer.body.id), secret: String(answer.body.secret) };
  };
  const link = (account: string, body: object = { name: "Deploy", subject: CLIENT_ID }) =>
    call("POST", `/api/service-accounts/${account}/identities`, body);
  const revoke = (account: string, credential: string) =>
    call("POST", `/api/service-accounts/${account}/credentials/${credential}/revoke`, {});
  const setColumn = (id: string, column: "expires_at" | "last_used_at", msAgo: number) =>
    db.batch([{ sql: `UPDATE credentials SET ${column} = ? WHERE id = ?`, params: [new Date(Date.now() - msAgo).toISOString(), id] }]);
  /** Calls as a machine identity the deployment verified, with no session. */
  async function asMachine(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const admin = user;
    user = MACHINE;
    try {
      return await call(method, path, body, headers);
    } finally {
      user = admin;
    }
  }

  beforeEach(async () => {
    await draft({ kind: "project", value: project("blog", ["de-DE"]) });
    await draft({ kind: "rule", value: rule("g-voice", "voice", GLOBAL, "Be friendly.") });
    await publishAll();
  });

  it("makes cst_ keys, stores only their hash and shows each once", async () => {
    const ci = await createAccount("CI", readGrant("blog"));
    const second = await addKey(ci.id, { name: "Second" });
    for (const secret of [ci.key, second.secret]) expect(secret).toMatch(/^cst_[A-Za-z0-9_-]{43}$/);
    expect(second.secret).not.toBe(ci.key);
    const rows = await db.all("SELECT secret_hash FROM credentials ORDER BY created_at, id");
    expect(rows.map((r) => r.secret_hash).sort()).toEqual([await sha256(ci.key), await sha256(second.secret)].sort());
    const visible = JSON.stringify(await stateOf());
    for (const secret of [ci.key, second.secret]) {
      expect(visible).not.toContain(secret);
      expect(visible).not.toContain(await sha256(secret));
    }
  });

  it("lists an account's creation before its first key, even when the clock ticks between them", async () => {
    let tick = Date.now() + 60_000;
    const toISOString = Date.prototype.toISOString;
    const clock = vi.spyOn(Date.prototype, "toISOString").mockImplementation(() => toISOString.call(new Date(tick++)));
    try {
      await createAccount("CI", readGrant("blog"));
    } finally {
      clock.mockRestore();
    }
    expect((await stateOf()).events.slice(0, 2).map((e) => e.title)).toEqual([
      "Inger added the key “First key” to CI (service account)",
      "Inger created CI (service account)",
    ]);
  });

  it("creates an account without a key that can't call until it gets one", async () => {
    const created = await call("POST", "/api/service-accounts", { name: "Later", grants: readGrant("blog") });
    expect(Object.keys(created.body)).toEqual(["id"]);
    const id = String(created.body.id);
    expect((await stateOf()).credentials).toEqual([]);
    const key = await addKey(id, { name: "Now" });
    expect((await fetchBundle("/api/v1/glossaries/blog/default", key.secret)).status).toBe(200);
  });

  it("keeps several keys working until each is revoked, for rotation without downtime", async () => {
    const ci = await createAccount("CI", readGrant("blog"));
    const next = await addKey(ci.id, { name: "Next" });
    expect((await fetchBundle("/api/v1/glossaries/blog/default", ci.key)).status).toBe(200);
    expect((await fetchBundle("/api/v1/glossaries/blog/default", next.secret)).status).toBe(200);
    expect((await revoke(ci.id, ci.keyId)).status).toBe(200);
    expect((await fetchBundle("/api/v1/glossaries/blog/default", ci.key)).status).toBe(401);
    expect((await fetchBundle("/api/v1/glossaries/blog/default", next.secret)).status).toBe(200);

    expect(await credentialOf(ci.keyId)).toMatchObject({ name: "First key", revokedAt: expect.any(String) as string });
    expect(await db.all("SELECT revoked_by FROM credentials WHERE id = ?", [ci.keyId])).toEqual([{ revoked_by: ADMIN.email }]);
    expect((await revoke(ci.id, ci.keyId)).status).toBe(409);
    expect((await revoke(ci.id, "00000000-0000-0000-0000-000000000000")).status).toBe(404);
    // Another account's key looks missing, and stays usable.
    const other = await createAccount("Other", readGrant("blog"));
    expect((await revoke(ci.id, other.keyId)).status).toBe(404);
    expect((await fetchBundle("/api/v1/glossaries/blog/default", other.key)).status).toBe(200);
  });

  it("stops an expired key and refuses expiries in the past", async () => {
    const ci = await createAccount("CI", readGrant("blog"));
    const soon = await addKey(ci.id, { name: "Soon", expiresAt: new Date(Date.now() + 60_000).toISOString() });
    expect(soon.status).toBe(200);
    expect((await fetchBundle("/api/v1/glossaries/blog/default", soon.secret)).status).toBe(200);
    await setColumn(soon.id, "expires_at", 1);
    expect((await fetchBundle("/api/v1/glossaries/blog/default", soon.secret)).status).toBe(401);
    expect((await fetchBundle("/api/v1/glossaries/blog/default", ci.key)).status).toBe(200);

    for (const body of [
      { name: "Past", expiresAt: new Date(Date.now() - 1000).toISOString() },
      { name: "Garbage", expiresAt: "next week" },
      { name: "Number", expiresAt: 1 },
      { name: "" },
      { name: "x".repeat(101) },
      {},
    ]) {
      expect((await addKey(ci.id, body)).status, JSON.stringify(body)).toBe(400);
    }
    // A bad key on create stores neither the account nor a key.
    const refused = await call("POST", "/api/service-accounts", { name: "Bad", grants: [], key: { name: "" } });
    expect(refused).toEqual({ status: 400, body: { error: "key.name can't be empty", code: "INVALID_REQUEST" } });
    expect((await stateOf()).serviceAccounts.map((a) => a.name)).toEqual(["CI"]);
    expect((await addKey("00000000-0000-0000-0000-000000000000")).status).toBe(404);
  });

  it("refuses Bearer values that aren't keys before looking them up", async () => {
    const ci = await createAccount("CI", readGrant("blog"));
    const hash = await sha256(ci.key);
    let lookups = 0;
    const counting: SqlDatabase = {
      all: (sql, params) => {
        if (sql.includes("FROM credentials WHERE kind = 'key'")) lookups++;
        return db.all(sql, params);
      },
      batch: (statements) => db.batch(statements),
    };
    app = readingEverything(previewing(createConstellation))({
      db: counting,
      snapshots: memorySnapshots(),
      identity: async () => user,
      admins: [ADMIN.email],
    });
    for (const value of [ci.key.slice(4), hash, `cst_${hash}`, `${ci.key}=`, ci.key.replace("cst_", "CST_")]) {
      expect((await fetchBundle("/api/v1/glossaries/blog/default", value)).status, value).toBe(401);
    }
    expect(lookups).toBe(0);
    // A value shaped like a key is looked up, and an unknown one gets the same 401.
    expect((await fetchBundle("/api/v1/glossaries/blog/default", `cst_${"A".repeat(43)}`)).status).toBe(401);
    expect(lookups).toBe(1);
  });

  it("records when a credential was last used, at most once a minute", async () => {
    const ci = await createAccount("CI", readGrant("blog"));
    expect((await credentialOf(ci.keyId))?.lastUsedAt).toBeNull();
    await fetchBundle("/api/v1/glossaries/blog/default", ci.key);
    const first = (await credentialOf(ci.keyId))?.lastUsedAt;
    expect(first).toEqual(expect.any(String));
    await fetchBundle("/api/v1/glossaries/blog/default", ci.key);
    expect((await credentialOf(ci.keyId))?.lastUsedAt).toBe(first);
    await setColumn(ci.keyId, "last_used_at", 61_000);
    const before = (await credentialOf(ci.keyId))?.lastUsedAt ?? "";
    await fetchBundle("/api/v1/glossaries/blog/default", ci.key);
    expect((await credentialOf(ci.keyId))?.lastUsedAt ?? "").toSatisfy((after: string) => after > before);
    // A refused call doesn't count as a use.
    await revoke(ci.id, ci.keyId);
    await setColumn(ci.keyId, "last_used_at", 61_000);
    const revoked = (await credentialOf(ci.keyId))?.lastUsedAt;
    await fetchBundle("/api/v1/glossaries/blog/default", ci.key);
    expect((await credentialOf(ci.keyId))?.lastUsedAt).toBe(revoked);
  });

  it("records which key or identity a service account acted with, and nothing for people", async () => {
    const ci = await createAccount("CI", READ_AND_DRAFT);
    await link(ci.id);
    const [identity] = (await stateOf()).credentials.filter((c) => c.kind === "identity");
    await fetchBundle("/api/v1/glossaries/blog/default", ci.key);
    await asMachine("POST", "/api/v1/requests", { items: [{ after: { kind: "rule", value: rule("r", "r", BLOG, "x") } }] });
    const events = (await stateOf()).events;
    expect(events.slice(0, 2).map((e) => [e.title, e.credential])).toEqual([
      ["CI (service account) asked to publish 1 change", identity?.id],
      ["CI (service account) fetched blog release 1", ci.keyId],
    ]);
    expect(events.filter((e) => !e.by.startsWith("service-account:")).every((e) => e.credential === null)).toBe(true);
  });

  it("lets a linked machine identity act as its account on the machine paths only", async () => {
    const ci = await createAccount("CI", READ_AND_DRAFT);
    expect((await asMachine("GET", "/api/v1/glossaries/blog/default")).status).toBe(401);
    expect((await link(ci.id)).status).toBe(200);
    expect((await asMachine("GET", "/api/v1/glossaries/blog/default")).status).toBe(200);
    const submitted = await asMachine("POST", "/api/v1/requests", {
      items: [{ after: { kind: "rule", value: rule("r", "r", BLOG, "x") } }],
    });
    expect(submitted.status).toBe(200);
    expect((await asMachine("POST", `/api/v1/requests/${String(submitted.body.id)}/withdraw`)).status).toBe(200);

    // People's paths never accept a machine, and the machine paths never accept a person.
    for (const [method, path] of [
      ["GET", "/api/everything"],
      ["POST", "/api/drafts"],
      ["POST", "/api/publish"],
      ["POST", "/api/service-accounts"],
    ] as const) {
      expect((await asMachine(method, path, method === "POST" ? {} : undefined)).status, path).toBe(401);
    }
    expect((await call("GET", "/api/v1/glossaries/blog/default")).status).toBe(401);
    expect((await call("POST", "/api/v1/requests", { items: [] })).status).toBe(401);
  });

  it("never falls back to the machine identity when an Authorization header is sent", async () => {
    const ci = await createAccount("CI", readGrant("blog"));
    await link(ci.id);
    for (const authorization of ["Bearer wrong", `Bearer ${ci.key}x`, "Basic abc", ""]) {
      expect((await asMachine("GET", "/api/v1/glossaries/blog/default", undefined, { authorization })).status, authorization).toBe(401);
    }
    // A valid key wins, even over another account's identity.
    const other = await createAccount("Other", []);
    expect((await asMachine("GET", "/api/v1/glossaries/blog/default", undefined, { authorization: `Bearer ${ci.key}` })).status).toBe(200);
    expect((await asMachine("GET", "/api/v1/glossaries/blog/default", undefined, { authorization: `Bearer ${other.key}` })).status).toBe(
      404,
    );
  });

  it("refuses an unlinked, revoked, expired or disabled identity the same way", async () => {
    const ci = await createAccount("CI", readGrant("blog"));
    const expected = { status: 401, body: { error: "Send a service account key as a Bearer token" } };
    expect(await asMachine("GET", "/api/v1/glossaries/blog/default")).toEqual(expected);

    await link(ci.id, { name: "Deploy", subject: CLIENT_ID, expiresAt: new Date(Date.now() + 60_000).toISOString() });
    const [identity] = (await stateOf()).credentials.filter((c) => c.kind === "identity");
    if (!identity) throw new Error("identity was not linked");
    await setColumn(identity.id, "expires_at", 1);
    expect(await asMachine("GET", "/api/v1/glossaries/blog/default")).toEqual(expected);
    await revoke(ci.id, identity.id);
    expect(await asMachine("GET", "/api/v1/glossaries/blog/default")).toEqual(expected);

    await link(ci.id);
    await call("POST", `/api/service-accounts/${ci.id}`, { name: "CI", grants: readGrant("blog"), disabled: true });
    expect(await asMachine("GET", "/api/v1/glossaries/blog/default")).toEqual(expected);
  });

  it("links a machine identity to one account at a time, and again once revoked", async () => {
    const ci = await createAccount("CI", readGrant("blog"));
    const other = await createAccount("Other", readGrant("blog"));
    expect((await link(ci.id)).status).toBe(200);
    const taken = {
      status: 409,
      body: { error: "That machine identity is already linked. Revoke that link first.", code: "IDENTITY_ALREADY_LINKED" },
    };
    expect(await link(ci.id)).toEqual(taken);
    expect(await link(other.id, { name: "Steal", subject: CLIENT_ID })).toEqual(taken);
    const [identity] = (await stateOf()).credentials.filter((c) => c.kind === "identity");
    expect(identity).toMatchObject({ account: ci.id, subject: CLIENT_ID, name: "Deploy", createdBy: ADMIN.email });
    await revoke(ci.id, identity?.id ?? "");
    expect((await link(other.id, { name: "Moved", subject: CLIENT_ID })).status).toBe(200);
    await call("POST", `/api/service-accounts/${other.id}`, { name: "Other", grants: [], disabled: false });
    // Now the identity acts as Other, which can't read anything.
    expect((await asMachine("GET", "/api/v1/glossaries/blog/default")).status).toBe(404);

    for (const subject of ["", "has space", "x".repeat(201), 42, undefined]) {
      expect((await link(ci.id, { name: "Bad", subject })).status, String(subject)).toBe(400);
    }
    expect((await link("00000000-0000-0000-0000-000000000000")).status).toBe(404);
  });

  it("records a revoke once when two admins revoke the same credential at once", async () => {
    const ci = await createAccount("CI", readGrant("blog"));
    const answers = await Promise.all([revoke(ci.id, ci.keyId), revoke(ci.id, ci.keyId)]);
    expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
    expect(answers.find((a) => a.status === 409)?.body).toEqual({ error: "This is already revoked", code: "CREDENTIAL_REVOKED" });
    expect((await stateOf()).events.filter((e) => e.title.includes("revoked")).map((e) => e.title)).toEqual([
      "Inger revoked the key “First key” of CI (service account)",
    ]);
    // The database refuses a second revoke even past the route's check, but still takes a last use.
    await expect(db.batch([revokeCredential(ci.keyId, new Date().toISOString(), "other@example.com")])).rejects.toThrow(REVOKED);
    await db.batch([touchCredential(ci.keyId, new Date().toISOString(), new Date().toISOString())]);
    expect(await db.all("SELECT revoked_by FROM credentials WHERE id = ?", [ci.keyId])).toEqual([{ revoked_by: ADMIN.email }]);
  });

  it("writes last use once for calls that arrive together", async () => {
    const ci = await createAccount("CI", readGrant("blog"));
    const lastUsed = async () => (await credentialOf(ci.keyId))?.lastUsedAt;
    await db.batch([{ sql: "UPDATE credentials SET last_used_at = '2026-01-01T00:00:00.000Z' WHERE id = ?", params: [ci.keyId] }]);
    // Both calls saw the old value and are a minute past it; only the first one writes.
    const staleBefore = "2026-01-01T00:00:30.000Z";
    await db.batch([touchCredential(ci.keyId, "2026-01-01T00:01:30.000Z", staleBefore)]);
    await db.batch([touchCredential(ci.keyId, "2026-01-01T00:01:31.000Z", staleBefore)]);
    expect(await lastUsed()).toBe("2026-01-01T00:01:30.000Z");
  });

  it("names keys and identities in activity when they're added and revoked", async () => {
    const ci = await createAccount("CI", readGrant("blog"));
    await link(ci.id);
    const [identity] = (await stateOf()).credentials.filter((c) => c.kind === "identity");
    await revoke(ci.id, identity?.id ?? "");
    await revoke(ci.id, ci.keyId);
    expect((await stateOf()).events.slice(0, 5).map((e) => [e.title, e.detail])).toEqual([
      ["Inger revoked the key “First key” of CI (service account)", ""],
      ["Inger revoked the linked identity “Deploy” of CI (service account)", ""],
      ["Inger linked “Deploy” to CI (service account)", `Machine identity ${CLIENT_ID}`],
      ["Inger added the key “First key” to CI (service account)", ""],
      ["Inger created CI (service account)", ""],
    ]);
  });

  it("stores expiresAt as an ISO UTC time whatever offset it was sent with", async () => {
    const ci = await createAccount("CI", readGrant("blog"));
    const offset = new Date(Date.now() + 3_600_000).toISOString().replace("Z", "-02:00");
    const key = await addKey(ci.id, { name: "Offset", expiresAt: offset });
    expect(key.status).toBe(200);
    expect((await credentialOf(key.id))?.expiresAt).toBe(new Date(offset).toISOString());
    expect((await credentialOf(key.id))?.expiresAt).toMatch(/Z$/);
  });

  it("never lets an identity's id or subject act as a key", async () => {
    const ci = await createAccount("CI", readGrant("blog"));
    expect((await link(ci.id)).status).toBe(200);
    const [identity] = (await stateOf()).credentials.filter((c) => c.kind === "identity");
    if (!identity) throw new Error("identity was not linked");
    expect((await asMachine("GET", "/api/v1/glossaries/blog/default")).status).toBe(200);
    expect((await revoke(ci.id, identity.id)).status).toBe(200);
    for (const value of [identity.id, CLIENT_ID, `cst_${CLIENT_ID}`]) {
      expect((await fetchBundle("/api/v1/glossaries/blog/default", value)).status, value).toBe(401);
    }
    expect((await asMachine("GET", "/api/v1/glossaries/blog/default")).status).toBe(401);
  });

  it("keeps an account's keys across a disable and re-enable, and across grant changes", async () => {
    const ci = await createAccount("CI", readGrant("blog"));
    const quiet = (list: EverythingAnswer["credentials"]) => list.map((c) => ({ ...c, lastUsedAt: null }));
    const before = quiet((await stateOf()).credentials);
    const update = (body: object) => call("POST", `/api/service-accounts/${ci.id}`, { name: "CI", ...body });
    await update({ grants: readGrant("blog"), disabled: true });
    expect((await fetchBundle("/api/v1/glossaries/blog/default", ci.key)).status).toBe(401);
    await update({ grants: readGrant("blog"), disabled: false });
    expect((await fetchBundle("/api/v1/glossaries/blog/default", ci.key)).status).toBe(200);
    await update({ grants: [], disabled: false });
    expect((await fetchBundle("/api/v1/glossaries/blog/default", ci.key)).status).toBe(404);
    await update({ grants: readGrant("blog"), disabled: false });
    expect((await fetchBundle("/api/v1/glossaries/blog/default", ci.key)).status).toBe(200);
    expect(quiet((await stateOf()).credentials)).toEqual(before);
  });

  it("doesn't record a use for an expired key or a disabled account", async () => {
    const ci = await createAccount("CI", readGrant("blog"));
    const soon = await addKey(ci.id, { name: "Soon", expiresAt: new Date(Date.now() + 60_000).toISOString() });
    await setColumn(soon.id, "expires_at", 1);
    expect((await fetchBundle("/api/v1/glossaries/blog/default", soon.secret)).status).toBe(401);
    expect((await credentialOf(soon.id))?.lastUsedAt).toBeNull();
    await call("POST", `/api/service-accounts/${ci.id}`, { name: "CI", grants: readGrant("blog"), disabled: true });
    expect((await fetchBundle("/api/v1/glossaries/blog/default", ci.key)).status).toBe(401);
    expect((await credentialOf(ci.keyId))?.lastUsedAt).toBeNull();
  });

  it("links a revoked identity's subject again to the same account as a new credential", async () => {
    const ci = await createAccount("CI", readGrant("blog"));
    await link(ci.id);
    const [first] = (await stateOf()).credentials.filter((c) => c.kind === "identity");
    await revoke(ci.id, first?.id ?? "");
    expect((await link(ci.id, { name: "Again", subject: CLIENT_ID })).status).toBe(200);
    const identities = (await stateOf()).credentials.filter((c) => c.kind === "identity");
    expect(identities).toHaveLength(2);
    expect(identities.filter((c) => c.revokedAt === null).map((c) => c.name)).toEqual(["Again"]);
    expect((await asMachine("GET", "/api/v1/glossaries/blog/default")).status).toBe(200);
    expect((await credentialOf(first?.id ?? ""))?.lastUsedAt).toBeNull();
  });

  it("records the credential on request and withdraw events too", async () => {
    const ci = await createAccount("CI", READ_AND_DRAFT);
    const authorization = `Bearer ${ci.key}`;
    const body = { items: [{ after: { kind: "rule", value: rule("r", "r", BLOG, "x") } }] };
    const submitted = await call("POST", "/api/v1/requests", body, { authorization });
    expect(submitted.status).toBe(200);
    const withdrawn = await call("POST", `/api/v1/requests/${String(submitted.body.id)}/withdraw`, undefined, { authorization });
    expect(withdrawn.status).toBe(200);
    const machineEvents = (await stateOf()).events.filter((e) => e.by.startsWith("service-account:"));
    expect(machineEvents.length).toBeGreaterThanOrEqual(2);
    expect(machineEvents.every((e) => e.credential === ci.keyId)).toBe(true);
  });
});

/** Imports `{ "terms": [{ "source", "translation" }] }` into one locale layer, updating terms it already has. */
const termsImport: GlossaryFormat = {
  id: "terms",
  label: "Terms",
  import({ content, target, workspace }) {
    if (target.locale === ALL_LOCALES) throw new Error("Pick a locale to import terms into");
    const { terms } = JSON.parse(content) as { terms: { source: string; translation: string }[] };
    const existing = workspace.terms.filter((t) => sameScope(t.scope, target));
    return terms.map(({ source, translation }): Entity => {
      const id = existing.find((t) => t.source.toLowerCase() === source.toLowerCase())?.id ?? crypto.randomUUID();
      return { kind: "term", value: { id, scope: target, source, translation } };
    });
  },
};

const brokenFormats: GlossaryFormat[] = [
  { id: "not-a-list", label: "Not a list", import: () => ({}) as unknown as Entity[] },
  {
    id: "too-many",
    label: "Too many",
    import: () => Array.from({ length: 5001 }, (_, i): Entity => ({ kind: "readme", value: { scope: GLOBAL, body: `${i}` } })),
  },
];

beforeEach(() => {
  user = ADMIN;
  db = sqlite();
  app = readingEverything(previewing(createConstellation))({
    db,
    snapshots: memorySnapshots(),
    identity: async () => user,
    admins: ["Inger@example.com"],
    formats: [...builtInFormats, termsImport],
  });
});

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> {
  body = await asSeenNow(body, async () => (await send("GET", "/api/everything")).body as unknown as EverythingAnswer);
  return send(method, path, body, headers);
}

type Answer = { status: number; body: Record<string, unknown> & { error?: string } };

async function send(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> {
  const response = await app.fetch(
    new Request(`https://constellation.test${path}`, {
      method,
      headers: body === undefined ? headers : { "content-type": "application/json", ...headers },
      body: body === undefined ? null : JSON.stringify(body),
    }),
  );
  // A new id on every error (tests/scenarios/request-log.ts), so answers can be compared whole.
  const { requestId: _requestId, ...answer } = (await response.json()) as Record<string, unknown> & { error?: string };
  return { status: response.status, body: answer };
}

const draft = (after: Entity) => call("POST", "/api/drafts", { items: [{ after }] });
const remove = (ref: string) => call("POST", "/api/drafts", { items: [{ ref, after: null }] });
const publishAll = async (note = "") => {
  const { body } = await call("GET", "/api/everything");
  return call("POST", "/api/publish", { drafts: body.drafts, note });
};
const fetchBundle = (path: string, token?: string) => call("GET", path, undefined, token ? { authorization: `Bearer ${token}` } : {});

/** What "Create read token" sends for a project's default source. */
const readGrant = (projectId: string, source = "default") => [{ project: projectId, source, locale: "*", permissions: ["glossary:read"] }];

/** A service account with one key, as "Create read token" makes it. */
/** A pending request's changes, which the state leaves out. */
const changesOf = async (id: string | undefined) => ((await call("GET", `/api/requests/${id}`)).body as unknown as ApprovalRequest).changes;

async function createAccount(name: string, grants: unknown[]) {
  const { status, body } = await call("POST", "/api/service-accounts", { name, grants, key: { name: "First key" } });
  expect(status).toBe(200);
  const key = body.key as { id: string; secret: string };
  return { id: String(body.id), key: key.secret, keyId: key.id };
}

async function seedBlog() {
  await draft({ kind: "project", value: project("blog", ["de-DE"]) });
  await draft({ kind: "rule", value: rule("g-voice", "voice", GLOBAL, "Be friendly.") });
  await publishAll("Initial import");
  return (await createAccount("Blog read token", readGrant("blog"))).key;
}

describe("server", () => {
  it("needs a signed-in user and JSON bodies", async () => {
    user = null;
    expect((await call("GET", "/api/everything")).status).toBe(401);
    user = ADMIN;
    const form = await app.fetch(new Request("https://constellation.test/api/drafts", { method: "POST", body: "after=x" }));
    expect(form.status).toBe(415);
    expect((await call("GET", "/elsewhere")).status).toBe(404);
  });

  it("answers the old /api/sites routes like any unknown route", async () => {
    await seedBlog();
    for (const [method, path, body] of [
      ["POST", "/api/sites/blog/token", {}],
      ["POST", "/api/sites/blog/pin", { release: 1 }],
    ] as const) {
      const unknown = await call(method, "/api/elsewhere/blog/token", body);
      const old = await call(method, path, body);
      expect(old).toEqual(unknown);
      expect(old.status).toBe(404);
    }
    user = null;
    expect((await call("POST", "/api/sites/blog/token", {})).status).toBe((await call("POST", "/api/elsewhere/x", {})).status);
  });

  it("keeps the project routes behind sign-in and admin rights", async () => {
    await seedBlog();
    user = null;
    expect((await call("POST", "/api/service-accounts", { name: "x", grants: [] })).status).toBe(401);
    expect((await call("POST", "/api/projects/blog/pin", { source: "default", release: 1 })).status).toBe(401);
    user = EDITOR;
    expect((await call("POST", "/api/projects/blog/pin", { source: "default", release: 1 })).status).toBe(403);
    const state = (await call("GET", "/api/everything")).body;
    expect(state).not.toHaveProperty("delivery");
    expect(state.sourceDelivery).toEqual([]);
  });

  it("rejects malformed matching flags and translations, and trims nothing it accepts", async () => {
    const bad = (
      value: object,
      kind: "dnt" | "term",
      field: RegExp,
      base = kind === "dnt" ? dnt("d", GLOBAL, "x") : term("t", SHARED_DE, "a", "b"),
    ) =>
      draft({ kind, value: { ...base, ...value } } as Entity).then((r) => {
        expect(r.status, JSON.stringify(value)).toBe(400);
        expect(r.body.error).toMatch(field);
      });
    for (const flag of ["ignoreCase", "inflections", "warnOnly"]) {
      for (const wrong of ["true", 1, null, [], {}]) {
        await bad({ [flag]: wrong }, "dnt", new RegExp(`dnt.${flag}`));
        await bad({ [flag]: wrong }, "term", new RegExp(`term.${flag}`));
      }
    }
    await bad({ translation: "   " }, "term", /term.translation/);
    await bad({ translation: "x".repeat(501) }, "term", /term.translation/);
    await bad({ translation: 5 }, "term", /term.translation/);
    await bad({ source: "x".repeat(501) }, "term", /term.source/);
    await bad({ term: "x".repeat(501) }, "dnt", /dnt.term/);
    await bad({ otherTranslations: "Gebiet" }, "term", /term.otherTranslations/);
    await bad({ otherTranslations: [5] }, "term", /term.otherTranslations\[0\]/);
    await bad({ otherTranslations: ["ok", ""] }, "term", /term.otherTranslations\[1\]/);
    await bad({ otherTranslations: ["x".repeat(501)] }, "term", /term.otherTranslations\[0\]/);
    await bad({ otherTranslations: Array.from({ length: 1001 }, () => "x") }, "term", /term.otherTranslations/);
    await bad({ otherTranslations: null }, "term", /term.otherTranslations/);
  });

  it("stores an empty otherTranslations list as none", async () => {
    const ok = await draft({ kind: "term", value: { ...term("e", SHARED_DE, "a", "b"), otherTranslations: [] } });
    expect(ok.status).toBe(200);
    expect((ok.body.drafts as { after: { value: object } }[])[0]?.after.value).not.toHaveProperty("otherTranslations");
  });

  it("publishes drafts into a numbered release and serves the bundle to token holders", async () => {
    const token = await seedBlog();
    const { body: state } = await call("GET", "/api/everything");
    expect(state.drafts).toEqual([]);
    expect(state.releases).toMatchObject([{ project: "blog", number: 1, locales: ["de-DE"], note: "Initial import", by: ADMIN.email }]);
    expect(state.me).toMatchObject({ email: ADMIN.email, admin: true });
    expect((state.releases as object[])[0]).not.toHaveProperty("snapshot");

    expect((await fetchBundle("/api/v1/glossaries/blog/default")).status).toBe(401);
    expect((await fetchBundle("/api/v1/glossaries/blog/default", "wrong")).status).toBe(401);
    const bundle = await fetchBundle("/api/v1/glossaries/blog/default", token);
    expect(bundle.body).toEqual({
      project: "blog",
      source: "default",
      release: 1,
      locales: {
        "de-DE": {
          version: "1",
          doNotTranslate: [],
          preferredTranslations: {},
          styleRules: [{ category: "voice", instruction: "Be friendly." }],
        },
      },
    });
    const { body: after } = await call("GET", "/api/everything");
    expect(after.sourceDelivery).toEqual([
      { project: "blog", source: "default", pin: null, fetchedAt: expect.any(String), fetchedRelease: 1 },
    ]);
  });

  it("keeps the published before across edits and drops an undone draft", async () => {
    await seedBlog();
    const edited = rule("g-voice", "voice", GLOBAL, "Be warm.");
    await draft({ kind: "rule", value: edited });
    const { body } = await draft({ kind: "rule", value: { ...edited, instruction: "Be very warm." } });
    expect(body.drafts).toMatchObject([
      { ref: "rule:g-voice", before: { value: { instruction: "Be friendly." } }, after: { value: { instruction: "Be very warm." } } },
    ]);
    const undone = await draft({ kind: "rule", value: rule("g-voice", "voice", GLOBAL, "Be friendly.") });
    expect(undone.body.drafts).toEqual([]);
  });

  it("publishes new entities from one request in the order they were sent", async () => {
    await seedBlog();
    const ids = ["z-first", "a-second", "m-third"];
    await call("POST", "/api/drafts", { items: ids.map((id) => ({ after: { kind: "rule", value: rule(id, id, GLOBAL, id) } })) });
    const { body } = await publishAll();
    expect((body.workspace as { rules: { id: string }[] }).rules.map((r) => r.id)).toEqual(["g-voice", ...ids]);
  });

  it("deletes entities and discards drafts", async () => {
    await seedBlog();
    await remove("rule:g-voice");
    await publishAll();
    const { body } = await call("GET", "/api/everything");
    expect((body.workspace as { rules: unknown[] }).rules).toEqual([]);
    await draft({ kind: "rule", value: rule("x", "x", GLOBAL, "X") });
    expect((await call("POST", "/api/drafts/discard", { refs: ["rule:x"] })).body.drafts).toEqual([]);
    expect((await remove("rule:missing")).status).toBe(404);
  });

  it("rejects invalid entities and moves between layers", async () => {
    const bad = await draft({ kind: "rule", value: rule("r", "r", GLOBAL, "x", { send: "matches", pattern: "(" }) });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/regular expression/);
    // PolyStella compiles patterns without flags, so this is valid there.
    expect((await draft({ kind: "rule", value: rule("r", "r", GLOBAL, "x", { send: "matches", pattern: "\\-" }) })).status).toBe(200);
    expect((await draft({ kind: "term", value: term("t", GLOBAL, "a", "b") })).status).toBe(400);
    const inflections = await draft({
      kind: "term",
      value: { ...term("p", SHARED_DE, "a", "b"), inflections: "yes" as unknown as boolean },
    });
    expect(inflections.body.error).toMatch(/term.inflections/);
    const dntWarnOnly = await draft({ kind: "dnt", value: { ...dnt("d", GLOBAL, "x"), warnOnly: null as unknown as boolean } });
    expect(dntWarnOnly.status).toBe(400);
    expect(dntWarnOnly.body.error).toMatch(/dnt.warnOnly/);
    const noTranslation = await draft({ kind: "term", value: term("n", SHARED_DE, "a", "") });
    expect(noTranslation.body.error).toMatch(/term.translation/);
    const emptyOther = await draft({ kind: "term", value: { ...term("e", SHARED_DE, "a", "b"), otherTranslations: [" "] } });
    expect(emptyOther.body.error).toMatch(/term.otherTranslations\[0\]/);
    expect((await draft({ kind: "project", value: project("shared", ["de-DE"]) })).status).toBe(400);
    await seedBlog();
    expect((await draft({ kind: "rule", value: rule("g-voice", "voice", BLOG, "Moved") })).status).toBe(400);
  });

  it("keeps each flag and several translations from draft to bundle, sending only what differs from the defaults", async () => {
    const token = await seedBlog();
    const entries: Entity[] = [
      { kind: "dnt", value: { ...dnt("d1", GLOBAL, "Worker"), ignoreCase: true, inflections: true } },
      { kind: "dnt", value: { ...dnt("d2", GLOBAL, "Page"), inflections: false, warnOnly: true } },
      { kind: "dnt", value: dnt("d3", GLOBAL, "Queue") },
      { kind: "term", value: { ...term("t1", SHARED_DE, "zone", "Zone"), ignoreCase: true } },
      {
        kind: "term",
        value: { ...term("t2", SHARED_DE, "edge", "Rand"), otherTranslations: ["Kante"], inflections: true, warnOnly: false },
      },
      { kind: "term", value: term("t3", SHARED_DE, "bot", "Bot") },
    ];
    for (const entry of entries) expect((await draft(entry)).status).toBe(200);
    await publishAll("flags");

    const { workspace } = (await call("GET", "/api/everything")).body as {
      workspace: { dnt: Record<string, unknown>[]; terms: Record<string, unknown>[] };
    };
    const stored = [...workspace.dnt, ...workspace.terms].map((e) => [e.id, e.ignoreCase, e.inflections, e.warnOnly, e.otherTranslations]);
    expect(stored).toEqual([
      ["d1", true, true, undefined, undefined],
      ["d2", undefined, false, true, undefined],
      ["d3", undefined, undefined, undefined, undefined],
      ["t1", true, undefined, undefined, undefined],
      ["t2", undefined, true, false, ["Kante"]],
      ["t3", undefined, undefined, undefined, undefined],
    ]);

    const bundle = await fetchBundle("/api/v1/glossaries/blog/default", token);
    expect(bundle.body.locales).toMatchObject({
      "de-DE": {
        doNotTranslate: [{ term: "Worker", ignoreCase: true, inflections: true }, { term: "Page", warnOnly: true }, "Queue"],
        preferredTranslations: {
          bot: "Bot",
          edge: { translation: ["Rand", "Kante"], inflections: true, warnOnly: false },
          zone: { translation: "Zone", ignoreCase: true },
        },
      },
    });
  });

  it("lets editors draft everywhere but publish only where they have a grant", async () => {
    await seedBlog();
    user = EDITOR;
    await draft({ kind: "term", value: term("t1", SHARED_DE, "data center", "Rechenzentrum") });
    expect((await publishAll()).status).toBe(403);
    expect((await call("POST", "/api/people", { email: EDITOR.email, name: "Roberta", grants: [] })).status).toBe(403);

    user = ADMIN;
    await call("POST", "/api/people", {
      email: "Roberta@Example.com",
      name: "Roberta",
      grants: [{ project: "shared", source: "*", locale: "de-DE" }],
    });
    user = EDITOR;
    const published = await publishAll();
    expect(published.status).toBe(200);
    expect(published.body.releases).toMatchObject([{ number: 1 }, { project: "blog", number: 2, locales: ["de-DE"] }]);
    expect((await call("POST", "/api/service-accounts", { name: "Blog CI", grants: readGrant("blog") })).status).toBe(403);
  });

  it("routes changes through approval requests and logs each step", async () => {
    await seedBlog();
    user = EDITOR;
    const voice = rule("g-voice", "voice", GLOBAL, "Be warm.");
    await draft({ kind: "rule", value: voice });
    const requested = await call("POST", "/api/requests", { refs: ["rule:g-voice"], note: "Warmer" });
    expect(requested.body.drafts).toEqual([]);
    const [request] = requested.body.requests as { id: string; status: string }[];
    expect(request?.status).toBe("pending");

    expect((await call("POST", `/api/requests/${request?.id}/approve`, {})).status).toBe(403);
    user = ADMIN;
    expect((await call("POST", `/api/requests/${request?.id}/withdraw`, {})).status).toBe(403);
    await draft({ kind: "rule", value: { ...voice, instruction: "Be very warm." } });
    const returned = await call("POST", `/api/requests/${request?.id}/return`, { comment: "Too much" });
    expect(returned.body.drafts).toMatchObject([
      { ref: "rule:g-voice", before: { value: { instruction: "Be friendly." } }, after: { value: { instruction: "Be very warm." } } },
    ]);
    expect(returned.body.requests).toMatchObject([{ status: "changes", comment: "Too much", settledBy: ADMIN.email }]);
    expect((await call("POST", `/api/requests/${request?.id}/approve`, {})).status).toBe(409);

    user = EDITOR;
    const again = await call("POST", "/api/requests", { refs: ["rule:g-voice"] });
    const second = (again.body.requests as { id: string; status: string }[]).find((r) => r.status === "pending");
    user = ADMIN;
    const approved = await call("POST", `/api/requests/${second?.id}/approve`, {});
    expect(approved.status).toBe(200);
    expect((approved.body.workspace as { rules: { instruction: string }[] }).rules[0]?.instruction).toBe("Be very warm.");
    expect((approved.body.events as { title: string }[]).map((e) => e.title)).toEqual([
      "Inger approved and published blog 2",
      "Roberta asked to publish 1 change",
      "Inger asked Roberta for changes",
      "Roberta asked to publish 1 change",
      "Inger added the key “First key” to Blog read token (service account)",
      "Inger created Blog read token (service account)",
      "Inger published blog 1",
    ]);
  });

  it("imports and exports through formats", async () => {
    await seedBlog();
    const content = JSON.stringify({ terms: [{ source: "data center", translation: "Rechenzentrum" }] });
    const imported = await call("POST", "/api/import", { format: "terms", scope: SHARED_DE, content });
    expect(imported.body).toMatchObject({
      imported: 1,
      drafts: [{ scope: SHARED_DE, after: { kind: "term", value: { source: "data center" } } }],
    });
    // Imports match against the draft, so importing again before publishing updates instead of duplicating.
    const again = JSON.stringify({ terms: [{ source: "Data Center", translation: "Datacenter" }] });
    const reimported = await call("POST", "/api/import", { format: "terms", scope: SHARED_DE, content: again });
    expect(reimported.body.drafts).toMatchObject([{ after: { value: { translation: "Datacenter" } } }]);
    await call("POST", "/api/import", { format: "terms", scope: SHARED_DE, content });
    expect((await call("POST", "/api/import", { format: "terms", scope: GLOBAL, content })).body.error).toMatch(/locale/);
    expect((await call("POST", "/api/import", { format: "nope", scope: SHARED_DE, content })).status).toBe(400);
    await publishAll();

    const response = await app.fetch(new Request("https://constellation.test/api/export?format=polystella-yaml&project=blog&locale=de-DE"));
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="blog-de-DE.yaml"');
    expect(await response.text()).toContain('"data center": "Rechenzentrum"');
    const { body } = await call("GET", "/api/everything");
    expect(body.formats).toEqual([
      { id: "polystella-yaml", label: "PolyStella glossary (YAML)", import: false, export: true },
      { id: "terms", label: "Terms", import: true, export: false },
    ]);
  });

  it("serves pinned and exact releases and leaves README-only releases at the same version", async () => {
    const token = await seedBlog();
    await draft({ kind: "readme", value: { scope: GLOBAL, body: "Hello" } });
    await publishAll("README");
    expect((await call("POST", "/api/projects/blog/pin", { source: "default", release: 1 })).status).toBe(200);
    expect((await call("POST", "/api/projects/blog/pin", { source: "default", release: 9 })).status).toBe(400);

    expect((await fetchBundle("/api/v1/glossaries/blog/default", token)).body.release).toBe(1);
    const exact = await fetchBundle("/api/v1/glossaries/blog/default/releases/2", token);
    expect(exact.body).toMatchObject({ release: 2, locales: { "de-DE": { version: "1" } } });
    expect((await fetchBundle("/api/v1/glossaries/blog/default/releases/7", token)).status).toBe(404);

    await call("POST", "/api/projects/blog/pin", { source: "default", release: null });
    expect((await fetchBundle("/api/v1/glossaries/blog/default", token)).body.release).toBe(2);
  });

  it("only moves pins of projects you can manage, and moves them on publish", async () => {
    await seedBlog();
    await call("POST", "/api/projects/blog/pin", { source: "default", release: 1 });
    await call("POST", "/api/people", {
      email: EDITOR.email,
      name: "Roberta",
      grants: [{ project: "shared", source: "*", locale: "de-DE" }],
    });
    user = EDITOR;
    await draft({ kind: "term", value: term("t1", SHARED_DE, "data center", "Rechenzentrum") });
    const { body } = await call("GET", "/api/everything");
    const refs = (body.drafts as { ref: string }[]).map((d) => d.ref);
    expect((await call("POST", "/api/publish", { refs, movePins: [{ project: "blog", source: "default" }] })).status).toBe(403);
    user = ADMIN;
    const published = await call("POST", "/api/publish", { refs, movePins: [{ project: "blog", source: "default" }] });
    expect(published.body.sourceDelivery).toMatchObject([{ project: "blog", source: "default", pin: 2 }]);
  });

  it("stops serving a deleted project's bundle and releases a removed locale", async () => {
    const token = await seedBlog();
    await draft({ kind: "project", value: project("blog", ["de-DE", "ja-JP"]) });
    await publishAll();
    await draft({ kind: "project", value: project("blog", ["de-DE"]) });
    const removed = await publishAll();
    expect(removed.body.releases).toMatchObject([{ number: 1 }, { number: 2, locales: ["ja-JP"] }, { number: 3, locales: [] }]);
    expect(Object.keys((await fetchBundle("/api/v1/glossaries/blog/default", token)).body.locales as object)).toEqual(["de-DE"]);

    await remove("project:blog");
    await publishAll();
    expect((await fetchBundle("/api/v1/glossaries/blog/default", token)).status).toBe(410);
    expect((await call("GET", "/api/everything")).body.sourceDelivery).toEqual([]);
  });

  it("rejects a publish over changed entries and a lost release race without writing anything", async () => {
    await seedBlog();
    await draft({ kind: "rule", value: rule("g-voice", "voice", GLOBAL, "Be warm.") });
    const other = JSON.stringify({ kind: "rule", value: rule("g-voice", "voice", GLOBAL, "Someone else.") });
    await db.batch([{ sql: "UPDATE entities SET entity = ? WHERE ref = 'rule:g-voice'", params: [other] }]);
    expect((await publishAll()).status).toBe(409);

    await call("POST", "/api/drafts/discard", { refs: ["rule:g-voice"] });
    await draft({ kind: "rule", value: rule("g-dates", "dates", GLOBAL, "ISO dates.") });
    // Another publish commits release 2 after this one read the releases but before it writes.
    const snapshots = memorySnapshots();
    const competing = {
      sql: "INSERT INTO releases (project, source, number, locales, note, by, at, snapshot) VALUES ('blog', 'default', 2, '[]', '', '', '', 'x')",
    };
    app = readingEverything(previewing(createConstellation))({
      db,
      identity: async () => user,
      admins: [ADMIN.email],
      snapshots: { ...snapshots, put: async (key) => void (key.endsWith(".default.json") || (await db.batch([competing]))) },
    });
    const raced = await publishAll();
    expect(raced.status).toBe(409);
    expect(raced.body.error).toMatch(/changed while this was being published/);
    const { body } = await call("GET", "/api/everything");
    expect((body.workspace as { rules: unknown[] }).rules).toHaveLength(1);
    expect(body.drafts).toMatchObject([{ ref: "rule:g-dates" }]);
  });

  it("withdraws, settles only once, and rebases newer drafts when approving", async () => {
    await seedBlog();
    user = EDITOR;
    await draft({ kind: "rule", value: rule("g-voice", "voice", GLOBAL, "Be warm.") });
    const first = await call("POST", "/api/requests", { refs: ["rule:g-voice"] });
    const firstId = (first.body.requests as { id: string }[])[0]?.id;
    const withdrawn = await call("POST", `/api/requests/${firstId}/withdraw`, {});
    expect(withdrawn.body.drafts).toMatchObject([{ ref: "rule:g-voice", after: { value: { instruction: "Be warm." } } }]);
    expect(withdrawn.body.requests).toMatchObject([{ status: "withdrawn" }]);
    expect((await call("POST", `/api/requests/${firstId}/withdraw`, {})).status).toBe(409);
    await expect(db.batch([{ sql: "UPDATE requests SET status = 'approved' WHERE id = ?", params: [firstId ?? ""] }])).rejects.toThrow(
      /already settled/,
    );

    const second = await call("POST", "/api/requests", { refs: ["rule:g-voice"] });
    const secondId = (second.body.requests as { id: string; status: string }[]).find((r) => r.status === "pending")?.id;
    await draft({ kind: "rule", value: rule("g-voice", "voice", GLOBAL, "Be very warm.") });
    user = ADMIN;
    const approved = await call("POST", `/api/requests/${secondId}/approve`, {});
    expect(approved.body.drafts).toMatchObject([
      { ref: "rule:g-voice", before: { value: { instruction: "Be warm." } }, after: { value: { instruction: "Be very warm." } } },
    ]);
    expect((await publishAll()).status).toBe(200);
  });

  it("refuses requests too big for one database row", async () => {
    const huge = "語".repeat(100_000);
    const scopes = [GLOBAL, BLOG, SHARED_DE, BLOG_DE, at("shared", "ja-JP"), at("blog", "ja-JP"), at("www", "global")];
    const projects = [project("blog", ["de-DE", "ja-JP"]), project("www", ["de-DE"])].map((value) => ({
      after: { kind: "project", value },
    }));
    const readmes = scopes.map((scope) => ({ after: { kind: "readme", value: { scope, body: huge } } }));
    await call("POST", "/api/drafts", { items: [...projects, ...readmes] });
    user = EDITOR;
    const { body } = await call("GET", "/api/everything");
    const refs = (body.drafts as { ref: string }[]).map((d) => d.ref);
    expect((await call("POST", "/api/requests", { refs })).status).toBe(413);
  });

  it("checks what import plugins return", async () => {
    app = readingEverything(previewing(createConstellation))({
      db,
      snapshots: memorySnapshots(),
      identity: async () => user,
      admins: [ADMIN.email],
      formats: brokenFormats,
    });
    expect((await call("POST", "/api/import", { format: "not-a-list", scope: GLOBAL, content: "" })).status).toBe(400);
    expect((await call("POST", "/api/import", { format: "too-many", scope: GLOBAL, content: "" })).status).toBe(413);
  });

  it("normalizes locale casing and accepts any Bearer casing", async () => {
    await draft({ kind: "project", value: project("blog", ["de-de"]) });
    await publishAll();
    const { key: token } = await createAccount("Blog read token", readGrant("blog"));
    const bundle = await call("GET", "/api/v1/glossaries/blog/default", undefined, { authorization: `bearer ${token}` });
    expect(Object.keys(bundle.body.locales as object)).toEqual(["de-DE"]);
    expect((await call("POST", "/api/projects/blog/pin", { source: "default", release: true })).status).toBe(400);
  });
});

describe("content sources", () => {
  const DEFAULT = { id: "default", name: "Default" };
  const MOBILE = { id: "mobile", name: "Mobile app" };
  const blog = (sources: ContentSource[], locales = ["de-DE", "ja-JP"]): Entity => ({
    kind: "project",
    value: project("blog", locales, { sources }),
  });
  const MOBILE_DE = at("blog", "de-DE", "mobile");
  const stateOf = async () => (await call("GET", "/api/everything")).body as unknown as EverythingAnswer;

  it("needs every project to have a default source, and keeps it", async () => {
    const noSources = await draft({ kind: "project", value: { ...project("blog", ["de-DE"]), sources: undefined } as unknown as Project });
    expect(noSources.status).toBe(400);
    expect(noSources.body.error).toMatch(/project.sources/);
    const noDefault = await draft(blog([MOBILE]));
    expect(noDefault.status).toBe(400);
    expect(noDefault.body.error).toMatch(/"default" source, which can't be deleted/);
    await seedBlog();
    expect((await draft(blog([MOBILE]))).status).toBe(400);
    expect((await stateOf()).drafts).toEqual([]);
  });

  it("checks source ids, names and locales", async () => {
    const refused = async (sources: unknown[], pattern: RegExp) => {
      const answer = await draft(blog(sources as ContentSource[], ["de-DE"]));
      expect(answer.status).toBe(400);
      expect(answer.body.error).toMatch(pattern);
    };
    await refused([DEFAULT, { ...MOBILE, locales: ["fr-FR"] }], /mobile can't use fr-FR: add it to the project first/);
    await refused([DEFAULT, { id: "all", name: "All" }], /"all" is reserved/);
    await refused([DEFAULT, { id: "a b", name: "Spaces" }], /may only contain letters/);
    await refused([DEFAULT, MOBILE, { ...MOBILE, name: "Again" }], /Two sources use the id mobile/);
    await refused([DEFAULT, { ...MOBILE, name: " " }], /can't be empty/);
    await refused([{ ...DEFAULT, locales: [] }], /default needs at least one locale/);
    const ok = await draft(blog([DEFAULT, { ...MOBILE, locales: ["de-de"] }], ["de-DE"]));
    expect((ok.body as unknown as EverythingAnswer).drafts[0]?.after).toMatchObject({
      value: { sources: [DEFAULT, { ...MOBILE, locales: ["de-DE"] }] },
    });
  });

  it("checks content settings with Core's own key path parser, and stores them canonical", async () => {
    const refused = async (settings: object, pattern: RegExp) => {
      const answer = await draft(blog([DEFAULT, { ...MOBILE, ...settings } as ContentSource]));
      expect(answer.status, JSON.stringify(settings)).toBe(400);
      expect(answer.body.error).toMatch(pattern);
    };
    await refused({ sourceLocale: "french" }, /sources\[1\].sourceLocale must be a locale tag/);
    await refused({ sourceLocale: "" }, /sourceLocale must be a locale tag/);
    await refused({ format: "docx" }, /format must be one of text, catalog, json, yaml, toml, markdown, mdx/);
    await refused({ format: "json", fields: ["title", "a..b"] }, /fields: malformed key path "a..b"/);
    await refused({ format: "json", fields: ["a.**.b"] }, /"\*\*" must be the last segment/);
    await refused({ format: "json", fields: [""] }, /empty key path/);
    await refused({ format: "json", fields: ["__proto__.x"] }, /reserved segment/);
    await refused({ format: "json", fields: "**" }, /fields must be a list/);
    const paths = Array.from({ length: 51 }, (_, i) => `k${i}`);
    await refused({ format: "json", fields: paths }, /sources\[1\].fields: Use at most 50 fields/);
    for (const format of ["text", "catalog", undefined])
      await refused({ format, fields: ["title"] }, /fields needs .*format to be one of json, yaml, toml, markdown, mdx/);
    for (const format of ["markdown", "mdx"]) {
      for (const path of ["seo.title", "tags[0]", "*", "[*]", "**", "tags.*", "[0]", "."])
        await refused({ format, fields: ["title", path] }, /isn't a top-level front matter field.*Nested fields and wildcards don't work/);
      await refused({ format, fields: ["a..b"] }, /malformed key path/);
    }
    await refused({ format: "catalog", messageSyntax: "gettext" }, /messageSyntax must be one of polystella, icu/);
    for (const format of ["json", undefined]) await refused({ format, messageSyntax: "icu" }, /messageSyntax needs .*format to be catalog/);
    expect((await stateOf()).drafts).toEqual([]);

    for (const format of ["json", "yaml", "toml"] as const) {
      const fields = ["products.*.name", '["a.b"]', '["tags[0]"]', "**", "**"];
      const saved = await draft(blog([DEFAULT, { ...MOBILE, sourceLocale: "fr-fr", format, fields }]));
      expect((saved.body as unknown as EverythingAnswer).drafts[0]?.after).toMatchObject({
        value: { sources: [DEFAULT, { ...MOBILE, sourceLocale: "fr-FR", format, fields: [...new Set(fields)] }] },
      });
    }
    for (const format of ["markdown", "mdx"] as const) {
      const fields = ["title", "tags", '["og.title"]', '["tags[0]"]', '["*"]'];
      const saved = await draft(blog([DEFAULT, { ...MOBILE, format, fields }]));
      expect((saved.body as unknown as EverythingAnswer).drafts[0]?.after).toMatchObject({
        value: { sources: [DEFAULT, { ...MOBILE, format, fields }] },
      });
    }
    // Fields only another format allows are refused, not dropped, when the format changes.
    await refused({ format: "markdown", fields: ["products.*.name"] }, /top-level front matter field/);
    // No fields chosen is the same as leaving them out.
    const none = await draft(blog([DEFAULT, { ...MOBILE, format: "markdown", fields: [] }]));
    expect((none.body as unknown as EverythingAnswer).drafts[0]?.after).toMatchObject({
      value: { sources: [DEFAULT, { ...MOBILE, format: "markdown" }] },
    });
  });

  it("publishes format, field and message syntax changes without a release, serving the same bundle bytes", async () => {
    await draft(blog([DEFAULT, MOBILE]));
    await draft({ kind: "term", value: term("t", BLOG_DE, "basket", "Warenkorb", { inflections: true }) });
    await publishAll();
    const { key } = await createAccount("Reader", readGrant("blog", "*"));
    const bytes = async () => {
      user = null;
      const answer = await app.fetch(
        new Request("https://constellation.test/api/v1/glossaries/blog/mobile", { headers: { authorization: `Bearer ${key}` } }),
      );
      user = ADMIN;
      return answer.text();
    };
    const [before, releases] = [await bytes(), (await stateOf()).releases];
    expect(before).toContain("Warenkorb");
    for (const settings of [
      { format: "json", fields: ["title"] },
      { format: "json", fields: ["**"] },
      { format: "catalog" },
      { format: "catalog", messageSyntax: "icu" },
      { format: "markdown" },
      { format: "markdown", fields: ["title"] },
      {},
    ] satisfies Partial<ContentSource>[]) {
      await draft(blog([DEFAULT, { ...MOBILE, ...settings }]));
      const published = await publishAll();
      expect(published.status).toBe(200);
      expect((await stateOf()).workspace.projects.blog?.sources[1]).toEqual({ ...MOBILE, ...settings });
      expect((await stateOf()).releases).toEqual(releases);
      expect(await bytes()).toBe(before);
    }
  });

  it("loads a project saved before content settings, and sees no change in saving it again", async () => {
    await seedBlog();
    const stored = (await stateOf()).workspace.projects.blog;
    if (!stored) throw new Error("no blog");
    expect(Object.keys(stored.sources[0] ?? {})).toEqual(["id", "name"]);
    expect((await draft({ kind: "project", value: stored })).body.drafts).toEqual([]);
    const count = (await stateOf()).releases.length;
    await draft({ kind: "project", value: { ...stored, sources: [{ ...DEFAULT, name: "Default", format: "markdown" }] } });
    expect((await publishAll()).status).toBe(200);
    expect((await stateOf()).releases).toHaveLength(count);
    // And clearing it again brings back exactly what was stored.
    await draft({ kind: "project", value: stored });
    await publishAll();
    expect((await stateOf()).workspace.projects.blog).toEqual(stored);
  });

  it("approves one request that changes two sources, releasing only the one whose glossary changes", async () => {
    await call("POST", "/api/people", {
      email: EDITOR.email,
      name: EDITOR.name,
      grants: [{ project: "blog", source: "mobile", locale: "*" }],
    });
    await draft(blog([DEFAULT, MOBILE]));
    await draft({ kind: "term", value: term("t", BLOG_DE, "basket", "Warenkorb") });
    await draft({ kind: "dnt", value: dnt("d", BLOG, "Acme") });
    await publishAll();

    user = EDITOR;
    await draft(
      blog([
        { ...DEFAULT, format: "json", fields: ["title"] },
        { ...MOBILE, sourceLocale: "fr-FR" },
      ]),
    );
    // A grant for one source doesn't reach project settings, not even that source's.
    expect((await call("POST", "/api/publish", { refs: ["project:blog"] })).status).toBe(403);
    const asked = await call("POST", "/api/requests", { refs: ["project:blog"], note: "French app" });
    const [request] = (asked.body as unknown as EverythingAnswer).requests;
    user = ADMIN;
    const { workspace, releases } = await stateOf();
    expect(previewChanges(workspace, await changesOf(request?.id)).map((d) => [d.source, d.locale, d.removed, d.added])).toEqual([
      ["mobile", "de-DE", [{ list: "preferredTranslations", source: "basket", entry: "Warenkorb" }], []],
    ]);
    expect((await call("POST", `/api/requests/${request?.id}/approve`, {})).status).toBe(200);
    const after = await stateOf();
    expect(after.releases.length - releases.length).toBe(1);
    expect(after.releases.filter((r) => r.source === "mobile").at(-1)).toMatchObject({ number: 2, locales: ["de-DE"] });
    expect(after.workspace.projects.blog?.sources).toEqual([
      { ...DEFAULT, format: "json", fields: ["title"] },
      { ...MOBILE, sourceLocale: "fr-FR" },
    ]);
    const { key } = await createAccount("Reader", readGrant("blog", "*"));
    const german = async (source: string) =>
      ((await fetchBundle(`/api/v1/glossaries/blog/${source}`, key)).body.locales as Record<string, object>)["de-DE"];
    expect(await german("mobile")).toMatchObject({ doNotTranslate: ["Acme"], preferredTranslations: {} });
    expect(await german("default")).toMatchObject({ doNotTranslate: ["Acme"], preferredTranslations: { basket: "Warenkorb" } });
  });

  describe("written in another language than the project", () => {
    const GUIDES: ContentSource = { id: "guides", name: "Guides", sourceLocale: "fr-FR" };
    const LEGAL: ContentSource = { id: "legal", name: "Legal", sourceLocale: "en-US" };
    const shop = (sources: ContentSource[] = [DEFAULT, GUIDES, LEGAL], extra: Partial<Project> = {}): Entity => ({
      kind: "project",
      value: project("blog", ["de-DE"], { sourceLocale: "en-GB", sources, ...extra }),
    });
    const GUIDES_DE = at("blog", "de-DE", "guides");
    const GRANT = [{ project: "blog", source: "*", locale: "*" }];
    const german = async (source: string, key: string) =>
      ((await fetchBundle(`/api/v1/glossaries/blog/${source}`, key)).body.locales as Record<string, { preferredTranslations: object }>)[
        "de-DE"
      ]?.preferredTranslations;
    const seed = async () => {
      await draft(shop());
      await draft({ kind: "term", value: term("project", BLOG_DE, "basket", "Warenkorb") });
      await draft({ kind: "term", value: term("shared", SHARED_DE, "cart", "Wagen") });
      await draft({ kind: "term", value: term("own", GUIDES_DE, "panier", "Korb") });
      await publishAll();
      return (await createAccount("Reader", readGrant("blog", "*"))).key;
    };
    const asEditor = async <T>(run: () => Promise<T>): Promise<T> => {
      user = EDITOR;
      try {
        return await run();
      } finally {
        user = ADMIN;
      }
    };
    const requestOf = (state: EverythingAnswer) => state.requests.find((r) => r.status === "pending");

    it("moves each source with its own locale when the project's changes, end to end through request, approval and release", async () => {
      const key = await seed();
      await call("POST", "/api/people", { email: EDITOR.email, name: EDITOR.name, grants: GRANT });
      const before = { default: await german("default", key), guides: await german("guides", key), legal: await german("legal", key) };
      expect(before).toEqual({
        default: { basket: "Warenkorb", cart: "Wagen" },
        guides: { panier: "Korb" },
        legal: { basket: "Warenkorb", cart: "Wagen" },
      });
      const defaultBytes = JSON.stringify((await fetchBundle("/api/v1/glossaries/blog/default", key)).body);

      await asEditor(async () => {
        await draft(shop(undefined, { sourceLocale: "fr-CA" }));
        expect((await call("POST", "/api/requests", { refs: ["project:blog"], note: "Now French" })).status).toBe(200);
      });
      const { workspace, releases, ...rest } = await stateOf();
      const request = requestOf({ workspace, releases, ...rest } as EverythingAnswer);
      // Guides now matches the project, and Legal no longer does; Help center follows the project, so it stays as it is.
      expect(previewChanges(workspace, await changesOf(request?.id)).map((d) => [d.source, d.removed.length, d.added.length])).toEqual([
        ["guides", 0, 2],
        ["legal", 2, 0],
      ]);
      expect((await call("POST", `/api/requests/${request?.id}/approve`, {})).status).toBe(200);

      const after = await stateOf();
      expect(after.releases.filter((r) => r.number > 1).map((r) => [r.source, r.locales])).toEqual([
        ["default", []],
        ["guides", ["de-DE"]],
        ["legal", ["de-DE"]],
      ]);
      expect({ default: await german("default", key), guides: await german("guides", key), legal: await german("legal", key) }).toEqual({
        default: before.default,
        guides: { basket: "Warenkorb", cart: "Wagen", panier: "Korb" },
        legal: {},
      });
      const defaultNow = (await fetchBundle("/api/v1/glossaries/blog/default", key)).body;
      expect(JSON.stringify({ ...defaultNow, release: 1 })).toBe(defaultBytes);

      // Clearing Guides' own locale makes it follow the project again, which moves no locale: only the region of its source locale changes.
      await draft(shop([DEFAULT, { id: "guides", name: "Guides" }, LEGAL], { sourceLocale: "fr-CA" }));
      await publishAll();
      const known = new Set(after.releases.map((r) => `${r.source} ${r.number}`));
      const added = (await stateOf()).releases.filter((r) => !known.has(`${r.source} ${r.number}`));
      expect(added.map((r) => [r.source, r.locales])).toEqual([["guides", []]]);
    });

    it("asks the approver to confirm again when the project's locale changed after the request was made", async () => {
      const key = await seed();
      await call("POST", "/api/people", { email: EDITOR.email, name: EDITOR.name, grants: GRANT });
      await asEditor(async () => {
        await draft({ kind: "term", value: term("later", BLOG_DE, "shelf", "Regal") });
        expect((await call("POST", "/api/requests", { refs: ["term:later"], note: "Shelf" })).status).toBe(200);
      });
      const requested = await stateOf();
      const request = requestOf(requested);
      // Guides ignores the project's terms now, but won't once the project is French.
      await draft(shop(undefined, { sourceLocale: "fr-CA" }));
      await publishAll();
      const published = await stateOf();

      const refused = await call("POST", `/api/requests/${request?.id}/approve`, {});
      expect(refused.status).toBe(409);
      expect(refused.body.error).toMatch(/changed since this request was made/);
      expect((await stateOf()).releases).toEqual(published.releases);
      expect(requestOf(await stateOf())?.id).toBe(request?.id);

      const changes = await changesOf(request?.id);
      const lines = previewChanges(published.workspace, changes).map((d) => [
        d.source,
        d.added.flatMap((l) => (l.list === "preferredTranslations" ? [l.source] : [])),
      ]);
      expect(lines).toContainEqual(["guides", ["shelf"]]);
      const confirm = await previewDigest(published.workspace, changes, null);
      expect((await call("POST", `/api/requests/${request?.id}/approve`, { confirm })).status).toBe(200);
      expect(await german("guides", key)).toMatchObject({ shelf: "Regal", basket: "Warenkorb" });
    });

    it("keeps content settings when a locale is removed, and a setting changed and put back is no draft", async () => {
      await draft({
        kind: "project",
        value: project("blog", ["de-DE", "ja-JP"], {
          sourceLocale: "en-GB",
          sources: [DEFAULT, { ...GUIDES, format: "json", fields: ["title"] }],
        }),
      });
      await draft({ kind: "term", value: term("own", at("blog", "ja-JP", "guides"), "panier", "かご") });
      await publishAll();
      const published = (await stateOf()).workspace.projects.blog;
      const settings: ContentSource = { ...GUIDES, format: "json", fields: ["title"] };
      const without = { ...published, locales: ["de-DE"] } as Project;
      expect((await draft({ kind: "project", value: without })).status).toBe(200);
      expect((await publishAll()).status).toBe(200);
      const after = await stateOf();
      expect(after.workspace.projects.blog?.sources[1]).toEqual(settings);
      expect(after.workspace.terms).toEqual([]);
      expect(after.releases.filter((r) => r.source === "guides").at(-1)).toMatchObject({ dropped: ["ja-JP"] });

      const edit = (format: ContentSource["format"]) =>
        draft({ kind: "project", value: { ...without, sources: [DEFAULT, { ...settings, format }] } });
      expect((await edit("yaml")).body.drafts).toHaveLength(1);
      expect((await edit("json")).body.drafts).toEqual([]);
      await draft({ kind: "project", value: { ...without, sources: [DEFAULT, { ...settings, sourceLocale: "pt-PT" }] } });
      expect((await draft({ kind: "project", value: without })).body.drafts).toEqual([]);
    });
  });

  it("stops a project's fields at exactly 100,000 characters as stored, counting every source", async () => {
    const length = (sources: ContentSource[]) => JSON.stringify(sources.map((s) => s.fields)).length;
    /** Key paths spread over six sources until the stored lists are `target` characters long. */
    const sourcesOf = (target: number): ContentSource[] => {
      const lists = Array.from({ length: 6 }, (_, i) => [`first${i}`]);
      const settled = (): ContentSource[] => [
        ...lists.map((fields, i): ContentSource => ({ id: i === 0 ? "default" : `s${i}`, name: `S${i}`, format: "json", fields })),
        { id: "plain", name: "Plain" },
      ];
      for (let n = 0; target - length(settled()) > 503; n++) lists[n % 6]?.push(`k${n}`.padEnd(400, "x"));
      // A comma and two quotes come with each path.
      lists[5]?.push("z".repeat(target - length(settled()) - 3));
      return settled();
    };
    const exact = sourcesOf(100_000);
    expect(length(exact)).toBe(100_000);
    const accepted = await draft(blog(exact));
    expect(accepted.body.error).toBeUndefined();
    expect(accepted.status).toBe(200);
    const over = sourcesOf(100_001);
    expect(length(over)).toBe(100_001);
    const refused = await draft(blog(over));
    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatch(/can't exceed 100000 characters/);
    // Fifty different paths fit in one source; the same one again doesn't count.
    const fifty = Array.from({ length: 51 }, (_, i) => `k${i % 50}`);
    expect((await draft(blog([DEFAULT, { ...MOBILE, format: "json", fields: fifty }]))).status).toBe(200);
    // A path stays at 500 characters, whatever the total.
    const long = { ...MOBILE, format: "json" as const, fields: [`k${"x".repeat(500)}`] };
    expect((await draft(blog([DEFAULT, long]))).status).toBe(400);
  });

  it("needs the whole project's grant to change content settings, for people and for service accounts", async () => {
    await seedBlog();
    await draft(blog([DEFAULT, MOBILE], ["de-DE"]));
    await publishAll();
    const stored = (await stateOf()).workspace.projects.blog;
    const withSettings = (settings: Partial<ContentSource>): Entity => ({
      kind: "project",
      value: { ...stored, sources: [DEFAULT, { ...MOBILE, ...settings }] } as Project,
    });
    const narrow = [
      { project: "blog", source: "mobile", locale: "*" },
      { project: "blog", source: "*", locale: "de-DE" },
    ];
    for (const grants of narrow) {
      await call("POST", "/api/people", { email: EDITOR.email, name: EDITOR.name, grants: [grants] });
      user = EDITOR;
      await draft(withSettings({ sourceLocale: "fr-FR" }));
      expect((await call("POST", "/api/publish", { refs: ["project:blog"] })).status).toBe(403);
      user = ADMIN;
      await call("POST", "/api/drafts", { items: [{ ref: "project:blog", after: null }] });
    }

    const grant = (project: string, source: string, locale: string) => ({ project, source, locale, permissions: ["glossary:draft"] });
    const items = (settings: Partial<ContentSource>) => [{ after: withSettings(settings) }];
    const submit = async (grants: object[], settings: Partial<ContentSource>) => {
      const bot = await createAccount(`Bot ${Math.random()}`, grants);
      return call("POST", "/api/v1/requests", { items: items(settings) }, { authorization: `Bearer ${bot.key}` });
    };
    expect((await submit([grant("blog", "mobile", "*")], { format: "json" })).status).toBe(403);
    expect((await submit([grant("blog", "*", "de-DE")], { format: "json" })).status).toBe(403);
    // A request through the machine route is checked like a draft.
    const whole = [grant("blog", "*", "*")];
    expect((await submit(whole, { format: "docx" as ContentSource["format"] })).status).toBe(400);
    expect((await submit(whole, { format: "json", fields: ["a..b"] })).status).toBe(400);
    expect((await submit(whole, { format: "json", fields: ["title"] })).status).toBe(200);
  });

  it("renames a source, but never reuses a deleted source's id in its project", async () => {
    await draft(blog([DEFAULT, MOBILE]));
    await publishAll();
    await draft(blog([DEFAULT, { ...MOBILE, name: "Phone app" }]));
    await publishAll();
    expect((await stateOf()).workspace.projects.blog?.sources).toEqual([DEFAULT, { ...MOBILE, name: "Phone app" }]);

    // Undoing a deletion before it's published is fine.
    await draft(blog([DEFAULT]));
    expect((await draft(blog([DEFAULT, { ...MOBILE, name: "Phone app" }]))).body.drafts).toEqual([]);

    await draft(blog([DEFAULT]));
    await publishAll();
    expect((await stateOf()).retiredSources).toEqual([{ project: "blog", source: "mobile" }]);
    const reused = await draft(blog([DEFAULT, MOBILE]));
    expect(reused.status).toBe(400);
    expect(reused.body.error).toMatch(/The source id mobile was deleted from blog and can't be used again/);

    // Later publishes don't free it, and another project can have a source with the same id and name.
    await draft({ kind: "project", value: project("www", ["de-DE"], { sources: [DEFAULT, MOBILE] }) });
    expect((await publishAll()).status).toBe(200);
    expect((await draft(blog([DEFAULT, MOBILE]))).status).toBe(400);
    expect((await stateOf()).workspace.projects.www?.sources).toEqual([DEFAULT, MOBILE]);
  });

  it("refuses entries in a project or source that doesn't exist", async () => {
    await seedBlog();
    const noSource = await draft({ kind: "rule", value: rule("r", "r", MOBILE_DE, "x") });
    expect(noSource.status).toBe(400);
    expect(noSource.body.error).toMatch(/blog has no source mobile/);
    const noProject = await draft({ kind: "rule", value: rule("r", "r", at("docs", "global"), "x") });
    expect(noProject.body.error).toMatch(/There's no project docs/);
    expect((await draft({ kind: "rule", value: rule("r", "r", at("shared", "global", "mobile"), "x") })).body.error).toMatch(
      /must be "all"/,
    );
    // A source in the draft is enough to draft its entries, but not to publish them without it.
    await draft(blog([DEFAULT, MOBILE]));
    expect((await draft({ kind: "rule", value: rule("r", "r", MOBILE_DE, "x") })).status).toBe(200);
    const alone = await call("POST", "/api/publish", { refs: ["rule:r"] });
    expect(alone.status).toBe(409);
    expect(alone.body.error).toMatch(/blog has no source mobile/);
    expect((await publishAll()).status).toBe(200);
  });

  it("deletes a source's entries in the same publish, and only that source's", async () => {
    const token = await seedBlog();
    await draft(blog([DEFAULT, MOBILE]));
    const mobileEntries: Entity[] = [
      { kind: "rule", value: rule("m-rule", "voice", MOBILE_DE, "Be brief.") },
      { kind: "dnt", value: dnt("m-dnt", at("blog", "global", "mobile"), "Basket") },
      { kind: "term", value: term("m-term", MOBILE_DE, "basket", "Korb") },
      { kind: "readme", value: { scope: MOBILE_DE, body: "Mobile notes" } },
    ];
    const kept: Entity[] = [
      { kind: "rule", value: rule("b-rule", "voice", BLOG, "Be casual.") },
      { kind: "term", value: term("d-term", at("blog", "de-DE", "default"), "basket", "Warenkorb") },
    ];
    await call("POST", "/api/drafts", { items: [...mobileEntries, ...kept].map((after) => ({ after })) });
    await publishAll();
    const bundleBefore = (await fetchBundle("/api/v1/glossaries/blog/default", token)).body;
    expect(bundleBefore.locales).toMatchObject({ "de-DE": { preferredTranslations: { basket: "Warenkorb" } } });

    // A draft made before the deletion goes with the source.
    await draft({ kind: "rule", value: rule("m-late", "late", MOBILE_DE, "Late.") });
    await draft(blog([DEFAULT]));
    const releasesBefore = (await stateOf()).releases;
    expect((await call("POST", "/api/publish", { refs: ["project:blog"], note: "Drop mobile" })).status).toBe(200);

    const after = await stateOf();
    const ws = after.workspace;
    expect([...ws.rules, ...ws.dnt, ...ws.terms].map((e) => e.id).sort()).toEqual(["b-rule", "d-term", "g-voice"]);
    expect(ws.readmes).toEqual([]);
    expect(after.retiredSources).toEqual([{ project: "blog", source: "mobile" }]);
    // Only the deleted source's entries go, so the bundle is unchanged and needs no release.
    expect(after.releases).toEqual(releasesBefore);
    expect((await fetchBundle("/api/v1/glossaries/blog/default", token)).body).toEqual(bundleBefore);
    expect(after.events[0]?.title).toMatch(/published 1 change/);
    expect(after.drafts).toEqual([]);
  });

  it("refuses a publish that deletes a source and edits one of its entries", async () => {
    await draft(blog([DEFAULT, MOBILE]));
    await draft({ kind: "rule", value: rule("m", "voice", MOBILE_DE, "Be brief.") });
    await publishAll();
    await draft({ kind: "rule", value: rule("m", "voice", MOBILE_DE, "Be briefer.") });
    await draft(blog([DEFAULT]));
    const both = await publishAll();
    expect(both.status).toBe(409);
    expect((await stateOf()).workspace.rules.map((r) => r.instruction)).toEqual(["Be brief."]);
  });

  it("closes a request inside a deleted source, so it can't be approved, and writes nothing", async () => {
    await draft(blog([DEFAULT, MOBILE]));
    await publishAll();
    user = EDITOR;
    await draft({ kind: "rule", value: rule("m", "voice", MOBILE_DE, "Be brief.") });
    await draft({ kind: "readme", value: { scope: MOBILE_DE, body: "Notes" } });
    const refs = ((await stateOf()).drafts as { ref: string }[]).map((d) => d.ref);
    const requested = await call("POST", "/api/requests", { refs });
    const id = (requested.body.requests as { id: string }[])[0]?.id;
    expect(requested.status).toBe(200);
    user = ADMIN;
    await draft(blog([DEFAULT]));
    await publishAll();
    const before = await stateOf();
    expect(before.requests).toMatchObject([{ status: "closed", comment: expect.stringMatching(/the source blog · Mobile app/) }]);
    const approved = await call("POST", `/api/requests/${id}/approve`, {});
    expect(approved.status).toBe(409);
    expect(approved.body.error).toMatch(/already closed/);
    const after = await stateOf();
    expect(after.workspace).toEqual(before.workspace);
    expect(after.releases).toEqual(before.releases);
    expect(after.events).toEqual(before.events);
  });

  it("deletes a source's readme along with the source", async () => {
    await draft(blog([DEFAULT, MOBILE]));
    await draft({ kind: "readme", value: { scope: at("blog", "global", "mobile"), body: "Notes" } });
    await draft({ kind: "readme", value: { scope: BLOG, body: "Project notes" } });
    await publishAll();
    expect((await stateOf()).workspace.readmes).toHaveLength(2);
    await draft(blog([DEFAULT]));
    expect((await publishAll()).status).toBe(200);
    expect((await stateOf()).workspace.readmes).toMatchObject([{ scope: BLOG, body: "Project notes" }]);
  });

  it("refuses to remove a project locale a narrowed source still lists", async () => {
    await draft(blog([DEFAULT, { ...MOBILE, locales: ["ja-JP"] }]));
    await publishAll();
    const refused = await draft(blog([DEFAULT, { ...MOBILE, locales: ["ja-JP"] }], ["de-DE"]));
    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatch(/mobile can't use ja-JP/);
    expect((await draft(blog([DEFAULT, MOBILE], ["de-DE"]))).status).toBe(200);
  });

  it("imports into a source scope, but only an existing one", async () => {
    await seedBlog();
    const content = JSON.stringify({ terms: [{ source: "basket", translation: "Korb" }] });
    const target = at("blog", "de-DE", "mobile");
    const missing = await call("POST", "/api/import", { format: "terms", scope: target, content });
    expect(missing.status).toBe(400);
    expect(missing.body.error).toMatch(/blog has no source mobile/);
    // The target is checked even when the file holds nothing to import.
    const empty = await call("POST", "/api/import", { format: "terms", scope: target, content: JSON.stringify({ terms: [] }) });
    expect(empty.status).toBe(400);
    await draft(blog([DEFAULT, MOBILE], ["de-DE"]));
    const imported = await call("POST", "/api/import", { format: "terms", scope: target, content });
    expect(imported.body).toMatchObject({ imported: 1, drafts: expect.arrayContaining([expect.objectContaining({ scope: target })]) });
    // Re-importing matches against the source's own terms only.
    await call("POST", "/api/import", { format: "terms", scope: at("blog", "de-DE", "default"), content });
    expect(((await stateOf()).drafts as { ref: string }[]).filter((d) => d.ref.startsWith("term:"))).toHaveLength(2);
    expect((await publishAll()).status).toBe(200);
  });

  it("discards drafts that edit or delete an entry removed with its source", async () => {
    await draft(blog([DEFAULT, MOBILE]));
    await draft({ kind: "rule", value: rule("m", "voice", MOBILE_DE, "Be brief.") });
    await draft({ kind: "term", value: term("t", MOBILE_DE, "basket", "Korb") });
    await publishAll();
    await draft({ kind: "rule", value: rule("m", "voice", MOBILE_DE, "Be briefer.") });
    await remove("term:t");
    await draft(blog([DEFAULT]));
    expect((await call("POST", "/api/publish", { refs: ["project:blog"] })).status).toBe(200);
    const state = await stateOf();
    expect(state.drafts).toEqual([]);
    expect([...state.workspace.rules, ...state.workspace.terms]).toEqual([]);
  });

  it("still deletes entries an earlier project deletion left behind", async () => {
    await draft(blog([DEFAULT, MOBILE]));
    await publishAll();
    await remove("project:blog");
    await publishAll();
    // Deletions published before entries went with their project left them in place.
    const leftover = { kind: "rule", value: rule("m", "voice", MOBILE_DE, "Be brief.") };
    await db.batch([{ sql: "INSERT INTO entities (ref, position, entity) VALUES ('rule:m', 99, ?)", params: [JSON.stringify(leftover)] }]);
    await remove("rule:m");
    expect((await publishAll()).status).toBe(200);
    expect((await stateOf()).workspace.rules).toEqual([]);
  });

  it("needs grants for the locale entries a source deletion removes", async () => {
    await draft(blog([DEFAULT, MOBILE]));
    await draft({ kind: "rule", value: rule("m", "voice", MOBILE_DE, "Be brief.") });
    await publishAll();
    await call("POST", "/api/people", {
      email: EDITOR.email,
      name: "Roberta",
      grants: [{ project: "blog", source: "*", locale: "global" }],
    });
    user = EDITOR;
    await draft(blog([DEFAULT]));
    const refused = await publishAll();
    expect(refused.status).toBe(403);
    expect(refused.body.error).toMatch(/blog:mobile:de-DE/);
    user = ADMIN;
    const state = await stateOf();
    expect(state.workspace.rules).toHaveLength(1);
    expect(state.retiredSources).toEqual([]);
  });

  it("lets only one of two publishes read from the same state write", async () => {
    await draft(blog([DEFAULT, MOBILE]));
    await publishAll();
    await draft(blog([DEFAULT]));
    // Another publish lands after this one read the state; deleting a non-default source cuts no release to race on.
    const racing: SqlDatabase = {
      all: async (sql, params) => {
        const rows = await db.all(sql, params);
        if (sql.includes("FROM publishes"))
          await db.batch([{ sql: "INSERT INTO publishes (number) SELECT MAX(number) + 1 FROM publishes" }]);
        return rows;
      },
      batch: (statements) => db.batch(statements),
    };
    const { drafts } = await stateOf();
    const fingerprint = await fingerprintOf(app, drafts);
    app = readingEverything(createConstellation)({
      db: racing,
      identity: async () => user,
      admins: [ADMIN.email],
      snapshots: memorySnapshots(),
    });
    const raced = await call("POST", "/api/publish", { drafts, fingerprint });
    expect([raced.status, raced.body.code]).toEqual([409, "PUBLISHED_SINCE"]);
    const state = await stateOf();
    expect(state.workspace.projects.blog?.sources).toEqual([DEFAULT, MOBILE]);
    expect(state.retiredSources).toEqual([]);
  });

  it("cuts a release when the default source narrows its locales", async () => {
    await draft(blog([DEFAULT]));
    await publishAll();
    const { key: token } = await createAccount("Blog read token", readGrant("blog"));
    const wide = (await fetchBundle("/api/v1/glossaries/blog/default", token)).body;
    expect(Object.keys(wide.locales as object)).toEqual(["de-DE", "ja-JP"]);
    const releases = (await stateOf()).releases.length;
    await draft(blog([{ ...DEFAULT, locales: ["ja-JP"] }]));
    await publishAll();
    expect((await stateOf()).releases.length).toBe(releases + 1);
    expect(Object.keys((await fetchBundle("/api/v1/glossaries/blog/default", token)).body.locales as object)).toEqual(["ja-JP"]);
    // Adding a source releases only that source, and narrowing it moves only its own releases.
    await draft(
      blog([
        { ...DEFAULT, locales: ["ja-JP"] },
        { ...MOBILE, locales: ["de-DE"] },
      ]),
    );
    await publishAll();
    const after = (await stateOf()).releases as { source: string }[];
    expect(after.filter((r) => r.source === "default")).toHaveLength(releases + 1);
    expect(after.filter((r) => r.source === "mobile")).toHaveLength(1);
  });
});

describe("entry states and review flags", () => {
  const stateOf = async () => (await call("GET", "/api/everything")).body as unknown as EverythingAnswer;
  const editVoice = async (instruction: string) => {
    await draft({ kind: "rule", value: rule("g-voice", "voice", GLOBAL, instruction) });
    await publishAll();
  };
  const keep = (flags: unknown) => call("POST", "/api/reviews/keep", { flags });

  it("checks markers", async () => {
    await seedBlog();
    const bad: [unknown, RegExp][] = [
      [marker("m", GLOBAL, "rules", "voice", "off"), /below Global/],
      [marker("m", BLOG, "terms", "basket", "off"), /needs a locale/],
      [marker("m", BLOG, "rules", "not an id", "off"), /marker.key/],
      [{ ...marker("m", BLOG, "rules", "voice", "off"), state: "maybe" }, /marker.state/],
      [{ ...marker("m", BLOG, "dnt", "Workers", "off"), ignoreCase: "yes" }, /marker.ignoreCase/],
      [{ ...marker("m", BLOG, "rules", "voice", "off"), list: "readmes" }, /marker.list/],
    ];
    for (const [value, error] of bad) {
      const response = await draft({ kind: "marker", value } as Entity);
      expect(response.status).toBe(400);
      expect(response.body.error).toMatch(error);
    }
    expect((await draft({ kind: "marker", value: marker("m", BLOG, "rules", "voice", "off") })).status).toBe(200);
    const second = await draft({ kind: "marker", value: marker("m2", BLOG, "rules", "voice", "on") });
    expect(second.status).toBe(400);
    expect(second.body.error).toMatch(/already turns that entry on or off/);
    expect((await draft({ kind: "marker", value: marker("m", BLOG, "rules", "voice", "on") })).status).toBe(200);
    expect((await draft({ kind: "marker", value: marker("m3", BLOG_DE, "rules", "voice", "on") })).status).toBe(200);
  });

  it("flags an edited version when its parent changes, and clears the flag when the entry is published again or reset", async () => {
    const token = await seedBlog();
    await draft({ kind: "rule", value: rule("p-voice", "voice", BLOG, "Be warm.") });
    await publishAll();
    expect((await stateOf()).reviews).toEqual([]);
    await editVoice("Be kind.");
    expect((await stateOf()).reviews).toEqual([{ ref: "rule:p-voice", reason: "changed", at: expect.any(String) }]);
    // The project's own version still wins until someone acts on the flag.
    expect((await fetchBundle("/api/v1/glossaries/blog/default", token)).body.locales).toMatchObject({
      "de-DE": { styleRules: [{ instruction: "Be warm." }] },
    });

    await draft({ kind: "rule", value: rule("p-voice", "voice", BLOG, "Be warm and kind.") });
    await publishAll();
    expect((await stateOf()).reviews).toEqual([]);

    await editVoice("Be gentle.");
    expect((await stateOf()).reviews).toHaveLength(1);
    await remove("rule:p-voice");
    await publishAll();
    expect((await stateOf()).reviews).toEqual([]);
  });

  it("keeps a flagged entry only for people who can publish its layer, and only the flag they saw", async () => {
    await seedBlog();
    await draft({ kind: "marker", value: marker("off", BLOG, "rules", "voice", "off") });
    await publishAll();
    await editVoice("Be kind.");
    const [flag] = (await stateOf()).reviews;
    expect(flag).toMatchObject({ ref: "marker:off", reason: "changed" });

    expect((await keep([])).status).toBe(400);
    expect((await keep([{ ref: "marker:nope", at: flag?.at }])).status).toBe(409);
    expect((await keep([{ ref: flag?.ref, at: "2000-01-01T00:00:00.000Z" }])).status).toBe(409);
    user = EDITOR;
    const denied = await keep([flag]);
    expect(denied.status).toBe(403);
    expect(denied.body.error).toMatch(/blog:all:global/);

    user = ADMIN;
    await call("POST", "/api/people", { email: EDITOR.email, name: "Roberta", grants: [{ project: "blog", source: "*", locale: "*" }] });
    user = EDITOR;
    const kept = await keep([flag]);
    expect(kept.status).toBe(200);
    const after = kept.body as unknown as EverythingAnswer;
    expect(after.reviews).toEqual([]);
    expect(after.events[0]).toMatchObject({ by: EDITOR.email, title: "Roberta kept 1 entry after a parent change" });
    expect((await keep([flag])).status).toBe(409);
  });

  const withMobile = async () => {
    await draft({
      kind: "project",
      value: project("blog", ["de-DE"], {
        sources: [
          { id: "default", name: "Default" },
          { id: "mobile", name: "Mobile" },
        ],
      }),
    });
    await publishAll();
  };
  const MOBILE = at("blog", "global", "mobile");

  it("keeps a flag across an unrelated publish, and a re-raise gives it a new `at` so the old one is stale", async () => {
    await seedBlog();
    await draft({ kind: "marker", value: marker("off", BLOG, "rules", "voice", "off") });
    await publishAll();
    await editVoice("Be kind.");
    const [first] = (await stateOf()).reviews;
    await draft({ kind: "rule", value: rule("g-dates", "dates", GLOBAL, "ISO dates.") });
    await publishAll();
    expect((await stateOf()).reviews).toEqual([first]);
    await new Promise((r) => setTimeout(r, 5));
    await editVoice("Be gentle.");
    const [second] = (await stateOf()).reviews;
    expect(second?.ref).toBe("marker:off");
    expect(second?.at).not.toBe(first?.at);
    expect((await keep([first])).status).toBe(409);
    expect((await keep([second])).status).toBe(200);
  });

  it("deleting a source clears the flags of its entries", async () => {
    await seedBlog();
    await withMobile();
    await draft({ kind: "rule", value: rule("m-voice", "voice", MOBILE, "Be brief.") });
    await publishAll();
    await editVoice("Be kind.");
    expect((await stateOf()).reviews.map((r) => r.ref)).toEqual(["rule:m-voice"]);
    await draft({ kind: "project", value: project("blog", ["de-DE"]) });
    await publishAll();
    expect((await stateOf()).reviews).toEqual([]);
  });

  it("keeping a mix of permitted and denied flags writes nothing", async () => {
    await seedBlog();
    await draft({ kind: "marker", value: marker("blog-off", BLOG, "rules", "voice", "off") });
    await draft({ kind: "project", value: project("www", ["de-DE"]) });
    await draft({ kind: "marker", value: marker("www-off", at("www", "global"), "rules", "voice", "off") });
    await publishAll();
    await editVoice("Be kind.");
    const flags = (await stateOf()).reviews;
    expect(flags.map((f) => f.ref).sort()).toEqual(["marker:blog-off", "marker:www-off"]);
    await call("POST", "/api/people", { email: EDITOR.email, name: "Roberta", grants: [{ project: "blog", source: "*", locale: "*" }] });
    user = EDITOR;
    const denied = await keep(flags);
    expect(denied.status).toBe(403);
    user = ADMIN;
    const after = await stateOf();
    expect(after.reviews).toEqual(flags);
    expect(after.events.map((e) => e.title)).not.toContain("Roberta kept 2 entries after a parent change");
  });

  it("lets a source grant keep and switch entries only in its own source", async () => {
    await seedBlog();
    await withMobile();
    const DEFAULT = at("blog", "global", "default");
    await draft({ kind: "rule", value: rule("g-dates", "dates", GLOBAL, "ISO dates.") });
    await draft({ kind: "rule", value: rule("g-tone", "tone", GLOBAL, "Plain words.") });
    await draft({ kind: "rule", value: rule("m-voice", "voice", MOBILE, "Be brief.") });
    await draft({ kind: "rule", value: rule("d-dates", "dates", DEFAULT, "Long dates.") });
    await draft({ kind: "marker", value: marker("p-off", BLOG, "rules", "tone", "off") });
    await publishAll();
    await draft({ kind: "rule", value: rule("g-voice", "voice", GLOBAL, "Be kind.") });
    await draft({ kind: "rule", value: rule("g-dates", "dates", GLOBAL, "RFC 3339 dates.") });
    await draft({ kind: "rule", value: rule("g-tone", "tone", GLOBAL, "Short words.") });
    await publishAll();
    const flags = (await stateOf()).reviews;
    const flag = (ref: string) => flags.find((f) => f.ref === ref);
    expect(flags.map((f) => f.ref).sort()).toEqual(["marker:p-off", "rule:d-dates", "rule:m-voice"]);
    await call("POST", "/api/people", {
      email: EDITOR.email,
      name: "Roberta",
      grants: [{ project: "blog", source: "mobile", locale: "*" }],
    });

    user = EDITOR;
    const sibling = await keep([flag("rule:d-dates")]);
    expect(sibling.status).toBe(403);
    expect(sibling.body.error).toContain("blog:default:global");
    const projectLayer = await keep([flag("marker:p-off")]);
    expect(projectLayer.status).toBe(403);
    expect(projectLayer.body.error).toContain("blog:all:global");
    expect((await keep([flag("rule:m-voice"), flag("rule:d-dates")])).status).toBe(403);
    expect((await keep([flag("rule:m-voice")])).status).toBe(200);
    expect((await stateOf()).reviews.map((f) => f.ref).sort()).toEqual(["marker:p-off", "rule:d-dates"]);

    const publish = (ref: string) => call("POST", "/api/publish", { refs: [ref] });
    await draft({ kind: "marker", value: marker("p-voice-off", BLOG, "rules", "voice", "off") });
    await draft({ kind: "marker", value: marker("d-tone-on", DEFAULT, "rules", "tone", "on") });
    await draft({ kind: "marker", value: marker("m-dates-off", MOBILE, "rules", "dates", "off") });
    expect((await publish("marker:p-voice-off")).status).toBe(403);
    expect((await publish("marker:d-tone-on")).status).toBe(403);
    expect((await publish("marker:m-dates-off")).status).toBe(200);
    expect((await stateOf()).workspace.markers.map((m) => m.id).sort()).toEqual(["m-dates-off", "p-off"]);
  });

  it("keeps independent drafts of one rule at project and source level, linked by the rule's id", async () => {
    const token = await seedBlog();
    await draft({
      kind: "project",
      value: project("blog", ["de-DE"], {
        sources: [
          { id: "default", name: "Default" },
          { id: "mobile", name: "Mobile" },
        ],
      }),
    });
    await publishAll();
    await draft({ kind: "rule", value: rule("p-voice", "voice", BLOG, "Be warm.") });
    await draft({ kind: "rule", value: rule("m-voice", "voice", at("blog", "global", "mobile"), "Be brief.") });
    await draft({ kind: "marker", value: marker("m-off", at("blog", "de-DE", "mobile"), "rules", "voice", "off") });
    expect((await stateOf()).drafts.map((d) => d.ref)).toEqual(["rule:p-voice", "rule:m-voice", "marker:m-off"]);
    await call("POST", "/api/drafts/discard", { refs: ["rule:m-voice"] });
    expect((await stateOf()).drafts.map((d) => d.ref)).toEqual(["rule:p-voice", "marker:m-off"]);
    await publishAll();
    const { workspace } = await stateOf();
    expect(workspace.rules.map((r) => [r.id, r.ruleId])).toEqual([
      ["g-voice", "voice"],
      ["p-voice", "voice"],
    ]);
    expect(workspace.markers).toEqual([marker("m-off", at("blog", "de-DE", "mobile"), "rules", "voice", "off")]);
    expect((await fetchBundle("/api/v1/glossaries/blog/default", token)).body.locales).toMatchObject({
      "de-DE": { styleRules: [{ instruction: "Be warm." }] },
    });
  });
});

describe("server edge cases", () => {
  const grant = (email: string, grants: { project: string; source: string; locale: string }[], name = "Roberta") =>
    call("POST", "/api/people", { email, name, grants });
  const stateOf = async () => (await call("GET", "/api/everything")).body;

  it("lets anyone discard anyone's draft, and ignores ones already gone", async () => {
    await seedBlog();
    await draft({ kind: "rule", value: rule("x", "x", GLOBAL, "X") });
    user = EDITOR;
    expect((await call("POST", "/api/drafts/discard", { refs: ["rule:x", "rule:never-existed"] })).body.drafts).toEqual([]);
    expect((await call("POST", "/api/drafts/discard", { refs: [] })).body.drafts).toEqual([]);
  });

  it("rejects a publish that mixes permitted and denied changes and writes nothing", async () => {
    await seedBlog();
    await grant(EDITOR.email, [{ project: "shared", source: "*", locale: "de-DE" }]);
    user = EDITOR;
    await draft({ kind: "term", value: term("t1", SHARED_DE, "data center", "Rechenzentrum") });
    await draft({ kind: "rule", value: rule("g-dates", "dates", GLOBAL, "ISO dates.") });
    const before = await stateOf();
    const refs = (before.drafts as { ref: string }[]).map((d) => d.ref);
    expect(refs).toHaveLength(2);

    const denied = await call("POST", "/api/publish", { refs, note: "both" });
    expect(denied.status).toBe(403);
    expect(denied.body.error).toMatch(/shared:all:global/);
    expect(denied.body.error).not.toMatch(/shared:all:de-DE/);

    const after = await stateOf();
    expect(after.workspace).toEqual(before.workspace);
    expect(after.releases).toEqual(before.releases);
    expect(after.events).toEqual(before.events);
    expect(after.drafts).toEqual(before.drafts);

    expect((await call("POST", "/api/publish", { refs: [refs[0]] })).status).toBe(200);
  });

  it("rejects publishing nothing or a draft that isn't there", async () => {
    await seedBlog();
    expect((await call("POST", "/api/publish", { refs: [] })).status).toBe(400);
    expect((await call("POST", "/api/publish", { refs: ["rule:nope"] })).status).toBe(409);
    expect((await call("POST", "/api/publish", {})).status).toBe(400);
  });

  it("serves a release number only for its own project", async () => {
    const blogToken = await seedBlog();
    await draft({ kind: "rule", value: rule("b-tone", "tone", BLOG, "Short.") });
    await publishAll();
    await draft({ kind: "project", value: project("www", ["de-DE"]) });
    await publishAll();
    const { key: wwwToken } = await createAccount("WWW read token", readGrant("www"));
    const releases = (await stateOf()).releases as { project: string; number: number }[];
    expect(releases.map((r) => `${r.project}@${r.number}`)).toEqual(["blog@1", "blog@2", "www@1"]);

    expect((await fetchBundle("/api/v1/glossaries/www/default/releases/1", wwwToken)).body.project).toBe("www");
    expect((await fetchBundle("/api/v1/glossaries/www/default/releases/2", wwwToken)).status).toBe(404);
    expect((await fetchBundle("/api/v1/glossaries/blog/default/releases/2", blogToken)).body.release).toBe(2);
    expect((await fetchBundle("/api/v1/glossaries/blog/default/releases/0", blogToken)).status).toBe(404);
    expect((await fetchBundle("/api/v1/glossaries/www/default", blogToken)).status).toBe(404);
    expect((await fetchBundle("/api/v1/glossaries/www/default/releases/1", blogToken)).status).toBe(404);
    expect((await fetchBundle("/api/v1/glossaries/ghost/default", blogToken)).status).toBe(404);
  });

  it("answers 404 for a token holder whose project has no release yet", async () => {
    await draft({ kind: "project", value: project("blog", []) });
    expect((await publishAll()).body.releases).toEqual([]);
    expect((await fetchBundle("/api/v1/glossaries/blog/default", "anything")).status).toBe(401);
    const { key: token } = await createAccount("Blog read token", readGrant("blog"));
    const response = await fetchBundle("/api/v1/glossaries/blog/default", token);
    expect(response.status).toBe(404);
    expect(response.body.error).toMatch(/no release/);
  });

  it("rejects exports of unknown projects, unused locales and bad parameters", async () => {
    await seedBlog();
    const exportOf = (query: string) => app.fetch(new Request(`https://constellation.test/api/export?${query}`));
    const ok = await exportOf("format=polystella-yaml&project=blog&locale=de-de");
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-disposition")).toContain("blog-de-DE.yaml");
    for (const [query, status, code] of [
      ["format=polystella-yaml&project=ghost&locale=de-DE", 404, "PROJECT_NOT_FOUND"],
      ["format=polystella-yaml&project=blog&locale=ja-JP", 404, "LOCALE_NOT_USED"],
      ["format=polystella-yaml&project=shared&locale=de-DE", 400, "NOTHING_TO_EXPORT"],
      ["format=polystella-yaml&project=blog", 400, "INVALID_REQUEST"],
      ["format=polystella-yaml&locale=de-DE", 400, "INVALID_REQUEST"],
      ["format=polystella-yaml&project=blog&locale=not%20a%20locale", 400, "INVALID_REQUEST"],
      ["format=polystella-yaml&project=a%2Fb&locale=de-DE", 400, "INVALID_REQUEST"],
      ["format=nope&project=blog&locale=de-DE", 400, "INVALID_REQUEST"],
      ["format=&project=blog&locale=de-DE", 400, "INVALID_REQUEST"],
      ["project=blog&locale=de-DE", 400, "INVALID_REQUEST"],
    ] as const) {
      const response = await exportOf(query);
      expect(response.status, query).toBe(status);
      expect(await response.json(), query).toMatchObject({ error: expect.any(String) as string, code });
    }
  });

  it("needs sign-in to export and only exports published state", async () => {
    await draft({ kind: "project", value: project("blog", ["de-DE"]) });
    const url = "https://constellation.test/api/export?format=polystella-yaml&project=blog&locale=de-DE";
    const drafted = await app.fetch(new Request(url));
    expect([drafted.status, await drafted.json()]).toMatchObject([404, { code: "PROJECT_NOT_FOUND" }]);
    user = null;
    expect((await app.fetch(new Request(url))).status).toBe(401);
  });

  it("validates publish grants for people", async () => {
    const people = async () => (await stateOf()).people as { email: string; name: string; grants: unknown[] }[];
    const bad: [string, unknown][] = [
      ["bad locale", [{ project: "blog", source: "*", locale: "de_DE" }]],
      ["empty locale", [{ project: "blog", source: "*", locale: "" }]],
      ["missing locale", [{ project: "blog" }]],
      ["missing project", [{ locale: "de-DE" }]],
      ["bad project", [{ project: "a b", source: "*", locale: "de-DE" }]],
      ["project wildcard in a pattern", [{ project: "bl*", source: "*", locale: "*" }]],
      ["locale wildcard in a pattern", [{ project: "blog", source: "*", locale: "de-*" }]],
      ["non-object grant", ["blog"]],
      ["number locale", [{ project: "blog", source: "*", locale: 5 }]],
    ];
    for (const [name, grants] of bad) {
      expect((await grant(EDITOR.email, grants as never)).status, name).toBe(400);
    }
    expect((await people()).find((p) => p.email === EDITOR.email)).toBeUndefined();

    expect((await call("POST", "/api/people", { email: "nobody", name: "N", grants: [] })).status).toBe(400);
    expect((await call("POST", "/api/people", { email: EDITOR.email, grants: [] })).status).toBe(400);
  });

  it("accepts wildcard, shared and all-locales grants and normalizes locale casing and email", async () => {
    const result = await grant("Roberta@Example.com", [
      { project: "*", source: "*", locale: "*" },
      { project: "shared", source: "*", locale: "global" },
      { project: "blog", source: "*", locale: "de-de" },
      { project: "*", source: "*", locale: "global" },
    ]);
    expect(result.status).toBe(200);
    const saved = (result.body.people as { email: string; grants: unknown[] }[]).find((p) => p.email === EDITOR.email);
    expect(saved?.grants).toEqual([
      { project: "*", source: "*", locale: "*" },
      { project: "shared", source: "*", locale: "global" },
      { project: "blog", source: "*", locale: "de-DE" },
      { project: "*", source: "*", locale: "global" },
    ]);
  });

  it("makes grants matter: an all-locales grant publishes Global but not a shared locale", async () => {
    await seedBlog();
    await grant(EDITOR.email, [{ project: "shared", source: "*", locale: "global" }]);
    user = EDITOR;
    await draft({ kind: "term", value: term("t", SHARED_DE, "edge", "Rand") });
    expect((await publishAll()).status).toBe(403);
    await call("POST", "/api/drafts/discard", { refs: ["term:t"] });
    await draft({ kind: "rule", value: rule("g-dates", "dates", GLOBAL, "ISO.") });
    expect((await publishAll()).status).toBe(200);
  });

  it("refuses grants that aren't a list instead of clearing them", async () => {
    await grant(EDITOR.email, [{ project: "blog", source: "*", locale: "*" }]);
    expect((await call("POST", "/api/people", { email: EDITOR.email, name: "Roberta", grants: "everything" })).status).toBe(400);
    const person = ((await call("GET", "/api/everything")).body.people as { email: string; grants: unknown[] }[]).find(
      (p) => p.email === EDITOR.email,
    );
    expect(person?.grants).toEqual([{ project: "blog", source: "*", locale: "*" }]);
  });
});

describe("source grants", () => {
  const SOURCES = [
    { id: "default", name: "Help center" },
    { id: "mobile", name: "Mobile app" },
    { id: "docs", name: "Docs" },
  ];
  const MOBILE_DE = at("blog", "de-DE", "mobile");
  const MOBILE_ALL = at("blog", "global", "mobile");
  const DOCS_DE = at("blog", "de-DE", "docs");
  const stateOf = async () => (await call("GET", "/api/everything")).body as unknown as EverythingAnswer;
  const setGrants = (grants: { project: string; source: string; locale: string }[], email = EDITOR.email) =>
    call("POST", "/api/people", { email, name: email === EDITOR.email ? "Roberta" : "Ada", grants });
  const APPROVER = { email: "ada@example.com", name: "Ada" };

  async function seed() {
    await draft({ kind: "project", value: project("blog", ["de-DE", "ja-JP"], { sources: SOURCES }) });
    await draft({ kind: "project", value: project("www", ["de-DE"]) });
    await draft({ kind: "term", value: term("blog-cart", BLOG_DE, "cart", "Warenkorb") });
    await publishAll();
  }

  /** Publishes one rule at `scope` as the current user, discarding it again when refused so the next try starts clean. */
  async function tryPublish(scope: ReturnType<typeof at>) {
    const id = `r-${scope.project}-${scope.source}-${scope.locale}`;
    await draft({ kind: "rule", value: rule(id, id, scope, "x") });
    const answer = await call("POST", "/api/publish", { refs: [`rule:${id}`] });
    if (answer.status !== 200) await call("POST", "/api/drafts/discard", { refs: [`rule:${id}`] });
    return answer;
  }

  it("lets a source grant publish only that source's own layers", async () => {
    await seed();
    await setGrants([{ project: "blog", source: "mobile", locale: "*" }]);
    user = EDITOR;
    expect((await tryPublish(MOBILE_DE)).status).toBe(200);
    expect((await tryPublish(MOBILE_ALL)).status).toBe(200);
    const before = await stateOf();
    for (const [scope, key] of [
      [DOCS_DE, "blog:docs:de-DE"],
      [BLOG_DE, "blog:all:de-DE"],
      [BLOG, "blog:all:global"],
      [SHARED_DE, "shared:all:de-DE"],
      [GLOBAL, "shared:all:global"],
      [at("www", "de-DE", "default"), "www:default:de-DE"],
    ] as const) {
      const refused = await tryPublish(scope);
      expect(refused.status, key).toBe(403);
      expect(refused.body.error, key).toContain(key);
    }
    // Project settings are the project's, service accounts are admins', and a pin is its own source's.
    await draft({ kind: "project", value: project("blog", ["de-DE", "ja-JP"], { name: "Renamed", sources: SOURCES }) });
    expect((await call("POST", "/api/publish", { refs: ["project:blog"] })).status).toBe(403);
    expect((await call("POST", "/api/service-accounts", { name: "Blog CI", grants: readGrant("blog") })).status).toBe(403);
    expect((await call("POST", "/api/projects/blog/pin", { source: "default", release: 1 })).status).toBe(403);
    expect((await call("POST", "/api/projects/blog/pin", { source: "docs", release: 1 })).status).toBe(403);
    const after = await stateOf();
    expect(after.workspace).toEqual(before.workspace);
    expect(after.releases).toEqual(before.releases);
    // Anything refused can still go to a publisher.
    expect((await call("POST", "/api/requests", { refs: ["project:blog"] })).status).toBe(200);
  });

  it("lets a project grant cover the project's layers and every source, but not shared layers or other projects", async () => {
    await seed();
    await setGrants([{ project: "blog", source: "*", locale: "*" }]);
    user = EDITOR;
    for (const scope of [MOBILE_DE, DOCS_DE, at("blog", "ja-JP", "default"), BLOG_DE, BLOG]) {
      expect((await tryPublish(scope)).status, JSON.stringify(scope)).toBe(200);
    }
    await draft({ kind: "project", value: project("blog", ["de-DE", "ja-JP"], { name: "Renamed", sources: SOURCES }) });
    expect((await call("POST", "/api/publish", { refs: ["project:blog"] })).status).toBe(200);
    expect((await call("POST", "/api/projects/blog/pin", { source: "mobile", release: 1 })).status).toBe(200);
    expect((await tryPublish(SHARED_DE)).status).toBe(403);
    expect((await tryPublish(at("www", "de-DE"))).status).toBe(403);
  });

  it("keeps a one-locale grant off other locales and the all-locales layers", async () => {
    await seed();
    await setGrants([
      { project: "blog", source: "*", locale: "de-DE" },
      { project: "www", source: "default", locale: "de-DE" },
    ]);
    user = EDITOR;
    expect((await tryPublish(BLOG_DE)).status).toBe(200);
    expect((await tryPublish(MOBILE_DE)).status).toBe(200);
    expect((await tryPublish(at("www", "de-DE", "default"))).status).toBe(200);
    expect((await tryPublish(at("blog", "ja-JP"))).status).toBe(403);
    expect((await tryPublish(at("blog", "ja-JP", "mobile"))).status).toBe(403);
    expect((await tryPublish(BLOG)).status).toBe(403);
    expect((await tryPublish(MOBILE_ALL)).status).toBe(403);
    expect((await tryPublish(at("www", "global", "default"))).status).toBe(403);
    expect((await call("POST", "/api/service-accounts", { name: "Blog CI", grants: readGrant("blog") })).status).toBe(403);
  });

  it("needs an approver to cover every change, and keeps the request intact when refused", async () => {
    await seed();
    await setGrants([{ project: "blog", source: "mobile", locale: "*" }], APPROVER.email);
    user = EDITOR;
    await draft({ kind: "rule", value: rule("m", "m", MOBILE_DE, "Short.") });
    await draft({ kind: "rule", value: rule("p", "p", BLOG_DE, "Formal.") });
    const requested = await call("POST", "/api/requests", { refs: ["rule:m", "rule:p"] });
    const [request] = (requested.body as unknown as EverythingAnswer).requests;
    user = APPROVER;
    const before = await stateOf();
    const changes = await changesOf(request?.id);
    for (const action of ["approve", "return"]) {
      const refused = await call("POST", `/api/requests/${request?.id}/${action}`, { comment: "No" });
      expect(refused.status, action).toBe(403);
      expect(refused.body.error, action).toContain("blog:all:de-DE");
    }
    const after = await stateOf();
    expect(after.workspace).toEqual(before.workspace);
    expect(after.requests).toEqual(before.requests);
    expect(await changesOf(request?.id)).toEqual(changes);

    user = ADMIN;
    await setGrants([{ project: "blog", source: "*", locale: "*" }], APPROVER.email);
    user = APPROVER;
    expect((await call("POST", `/api/requests/${request?.id}/approve`, {})).status).toBe(200);
  });

  it("needs coverage of a deleted source's entries to publish or approve its deletion", async () => {
    await seed();
    await draft({ kind: "rule", value: rule("m", "m", MOBILE_DE, "Short.") });
    await publishAll();
    const without = project("blog", ["de-DE", "ja-JP"], { sources: SOURCES.filter((s) => s.id !== "mobile") });

    // A source grant can't delete its own source: that's a project setting.
    await setGrants([{ project: "blog", source: "mobile", locale: "*" }]);
    user = EDITOR;
    await draft({ kind: "project", value: without });
    const bySource = await publishAll();
    expect(bySource.status).toBe(403);
    expect(bySource.body.error).toContain("blog:all:global");

    // Project settings alone don't cover the de-DE entries the deletion removes, for a publisher or an approver.
    user = ADMIN;
    await setGrants([{ project: "blog", source: "*", locale: "global" }], APPROVER.email);
    user = EDITOR;
    const requested = await call("POST", "/api/requests", { refs: ["project:blog"] });
    const [request] = (requested.body as unknown as EverythingAnswer).requests;
    user = APPROVER;
    const refused = await call("POST", `/api/requests/${request?.id}/approve`, {});
    expect(refused.status).toBe(403);
    expect(refused.body.error).toContain("blog:mobile:de-DE");
    expect((await stateOf()).retiredSources).toEqual([]);

    user = ADMIN;
    await setGrants(
      [
        { project: "blog", source: "*", locale: "global" },
        { project: "blog", source: "mobile", locale: "*" },
      ],
      APPROVER.email,
    );
    user = APPROVER;
    // The approver's new grant lies inside the deleted source, so what the deletion stops changed: confirm it.
    const now = await stateOf();
    const changes = await changesOf(request?.id);
    const confirm = await previewDigest(now.workspace, changes, deletionImpact(now, changes, request?.id));
    expect(confirm).not.toBe(request?.preview);
    expect((await call("POST", `/api/requests/${request?.id}/approve`, { confirm })).status).toBe(200);
    expect((await stateOf()).retiredSources).toEqual([{ project: "blog", source: "mobile" }]);
  });

  it("keeps a grant for a deleted source stored, but lets it cover nothing", async () => {
    await seed();
    const mobileGrant = { project: "blog", source: "mobile", locale: "*" };
    await setGrants([mobileGrant], APPROVER.email);
    user = EDITOR;
    await draft({ kind: "rule", value: rule("m", "m", MOBILE_DE, "Short.") });
    const requested = await call("POST", "/api/requests", { refs: ["rule:m"] });
    const [request] = (requested.body as unknown as EverythingAnswer).requests;

    user = ADMIN;
    await draft({ kind: "project", value: project("blog", ["de-DE", "ja-JP"], { sources: SOURCES.filter((s) => s.id !== "mobile") }) });
    await publishAll();
    // Saving the person again keeps the grant.
    expect((await setGrants([mobileGrant], APPROVER.email)).status).toBe(200);
    expect((await stateOf()).people.find((p) => p.email === APPROVER.email)?.grants).toEqual([mobileGrant]);

    // The request lay inside the source, so the deletion closed it; the grant can't settle or publish anything there.
    user = APPROVER;
    expect((await call("POST", `/api/requests/${request?.id}/approve`, {})).status).toBe(409);
    expect((await stateOf()).requests[0]?.status).toBe("closed");
    expect((await draft({ kind: "rule", value: rule("m2", "m2", MOBILE_DE, "Short.") })).status).toBe(400);
    expect((await call("POST", "/api/projects/blog/pin", { source: "mobile", release: 1 })).status).toBe(403);
  });

  it("keeps a source grant for all locales apart from its locale entries", async () => {
    await seed();
    await setGrants([{ project: "blog", source: "mobile", locale: "global" }]);
    user = EDITOR;
    expect((await tryPublish(MOBILE_ALL)).status).toBe(200);
    expect((await tryPublish(MOBILE_DE)).status).toBe(403);
  });

  it("lets a grant for every project, source and locale publish everything, shared layers included", async () => {
    await seed();
    await setGrants([{ project: "*", source: "*", locale: "*" }]);
    user = EDITOR;
    for (const scope of [MOBILE_DE, DOCS_DE, BLOG_DE, BLOG, SHARED_DE, GLOBAL, at("www", "de-DE", "default")]) {
      expect((await tryPublish(scope)).status, JSON.stringify(scope)).toBe(200);
    }
  });

  it("names every scope a publish isn't covered for", async () => {
    await seed();
    await setGrants([{ project: "blog", source: "mobile", locale: "*" }]);
    user = EDITOR;
    await draft({ kind: "rule", value: rule("a", "a", BLOG_DE, "x") });
    await draft({ kind: "rule", value: rule("b", "b", DOCS_DE, "x") });
    await draft({ kind: "rule", value: rule("c", "c", MOBILE_DE, "x") });
    const refused = await call("POST", "/api/publish", { refs: ["rule:a", "rule:b", "rule:c"] });
    expect(refused.status).toBe(403);
    expect(refused.body.error).toContain("blog:all:de-DE");
    expect(refused.body.error).toContain("blog:docs:de-DE");
    expect(refused.body.error).not.toContain("blog:mobile:de-DE");
  });

  it("needs a grant for every locale to pin, not one for the All-locales layer", async () => {
    await seed();
    await setGrants([
      { project: "blog", source: "mobile", locale: "global" },
      { project: "blog", source: "*", locale: "de-DE" },
    ]);
    user = EDITOR;
    expect((await call("POST", "/api/projects/blog/pin", { source: "mobile", release: 1 })).status).toBe(403);
    await draft({ kind: "rule", value: rule("m", "m", MOBILE_ALL, "x") });
    const moved = await call("POST", "/api/publish", { refs: ["rule:m"], movePins: [{ project: "blog", source: "mobile" }] });
    expect(moved.status).toBe(403);
    expect(moved.body.error).toContain("move the pin of blog/mobile");
    user = ADMIN;
    await setGrants([{ project: "blog", source: "mobile", locale: "*" }]);
    user = EDITOR;
    expect((await call("POST", "/api/projects/blog/pin", { source: "mobile", release: 1 })).status).toBe(200);
  });

  it("lets a source grant pin and move the pin of its own source only", async () => {
    await seed();
    await setGrants([{ project: "blog", source: "mobile", locale: "*" }]);
    user = EDITOR;
    await draft({ kind: "rule", value: rule("m", "m", MOBILE_DE, "x") });
    const before = await stateOf();
    const refused = await call("POST", "/api/publish", { refs: ["rule:m"], movePins: [{ project: "blog", source: "default" }] });
    expect(refused.status).toBe(403);
    expect((await stateOf()).workspace).toEqual(before.workspace);
    expect((await call("POST", "/api/projects/blog/pin", { source: "mobile", release: 1 })).status).toBe(200);
    const moved = await call("POST", "/api/publish", { refs: ["rule:m"], movePins: [{ project: "blog", source: "mobile" }] });
    expect(moved.status).toBe(200);
    expect((await stateOf()).sourceDelivery).toMatchObject([{ source: "mobile", pin: 2 }]);
  });

  it("covers nothing for a grant naming a deleted source or project, when pinning or moving pins", async () => {
    await seed();
    user = ADMIN;
    await setGrants([{ project: "blog", source: "mobile", locale: "*" }]);
    await setGrants([{ project: "blog", source: "*", locale: "*" }], APPROVER.email);
    await draft({ kind: "project", value: project("blog", ["de-DE", "ja-JP"], { sources: SOURCES.slice(0, 1) }) });
    const dropped = await call("POST", "/api/publish", { refs: ["project:blog"] });
    expect(dropped.body.error ?? "").toBe("");
    user = EDITOR;
    expect((await call("POST", "/api/projects/blog/pin", { source: "mobile", release: 1 })).status).toBe(403);
    user = ADMIN;
    await draft({ kind: "rule", value: rule("d", "d", BLOG_DE, "x") });
    user = EDITOR;
    const moved = await call("POST", "/api/publish", { refs: ["rule:d"], movePins: [{ project: "blog", source: "mobile" }] });
    expect(moved.status).toBe(403);
    expect(moved.body.error).toContain("move the pin of blog/mobile");

    user = ADMIN;
    await call("POST", "/api/drafts/discard", { refs: ["rule:d"] });
    await remove("project:blog");
    expect((await publishAll()).status).toBe(200);
    user = APPROVER;
    for (const body of [
      { source: "default", release: 1 },
      { source: "mobile", release: 1 },
    ]) {
      expect((await call("POST", "/api/projects/blog/pin", body)).status).toBe(403);
    }
    expect((await stateOf()).sourceDelivery).toEqual([]);
  });

  it("needs both source grants to approve a request in two sources, and lets the requester withdraw without grants", async () => {
    await seed();
    user = EDITOR;
    await draft({ kind: "rule", value: rule("m", "m", MOBILE_DE, "x") });
    await draft({ kind: "rule", value: rule("d", "d", DOCS_DE, "x") });
    const requested = await call("POST", "/api/requests", { refs: ["rule:m", "rule:d"] });
    const [request] = (requested.body as unknown as EverythingAnswer).requests;

    user = ADMIN;
    await setGrants([{ project: "blog", source: "mobile", locale: "*" }], APPROVER.email);
    user = APPROVER;
    expect((await call("POST", `/api/requests/${request?.id}/approve`, {})).status).toBe(403);

    user = ADMIN;
    await setGrants(
      [
        { project: "blog", source: "mobile", locale: "*" },
        { project: "blog", source: "docs", locale: "de-DE" },
      ],
      APPROVER.email,
    );
    user = APPROVER;
    expect((await call("POST", `/api/requests/${request?.id}/approve`, {})).status).toBe(200);

    user = EDITOR;
    await draft({ kind: "rule", value: rule("w", "w", DOCS_DE, "x") });
    const second = await call("POST", "/api/requests", { refs: ["rule:w"] });
    const [pending] = (second.body as unknown as EverythingAnswer).requests.filter((r) => r.status === "pending");
    expect((await call("POST", `/api/requests/${pending?.id}/withdraw`, {})).status).toBe(200);
    expect((await stateOf()).requests.find((r) => r.id === pending?.id)?.status).toBe("withdrawn");
  });

  it("doesn't let a source grant move a newly approved project entry into its source", async () => {
    await seed();
    await setGrants([{ project: "blog", source: "*", locale: "*" }], APPROVER.email);
    await setGrants([{ project: "blog", source: "mobile", locale: "*" }]);
    user = { email: "bob@example.com", name: "Bob" };
    await draft({ kind: "rule", value: rule("x", "x", BLOG_DE, "Formal.") });
    const [request] = ((await call("POST", "/api/requests", { refs: ["rule:x"] })).body as unknown as EverythingAnswer).requests;
    // Same id in the mobile layer, drafted while the request waits.
    user = EDITOR;
    expect((await draft({ kind: "rule", value: rule("x", "x", MOBILE_DE, "Casual.") })).status).toBe(200);
    user = APPROVER;
    expect((await call("POST", `/api/requests/${request?.id}/approve`, {})).status).toBe(200);
    const before = await stateOf();
    expect(before.drafts).toMatchObject([{ ref: "rule:x", before: null, scope: MOBILE_DE }]);

    user = EDITOR;
    const moved = await call("POST", "/api/publish", { refs: ["rule:x"] });
    expect(moved.status).toBe(409);
    const after = await stateOf();
    expect(after.workspace.rules.find((r) => r.id === "x")?.scope).toEqual(BLOG_DE);
    expect(after.releases).toEqual(before.releases);

    // Even a draft that already carries the project entry as its before can't be published with a source grant.
    const forged = { ...before.drafts[0], before: { kind: "rule", value: rule("x", "x", BLOG_DE, "Formal.") } };
    await db.batch([{ sql: "UPDATE drafts SET before = ? WHERE ref = 'rule:x'", params: [JSON.stringify(forged.before)] }]);
    const refused = await call("POST", "/api/publish", { refs: ["rule:x"] });
    expect(refused.status).toBe(403);
    expect(refused.body.error).toContain("blog:all:de-DE");
    expect((await stateOf()).workspace.rules.find((r) => r.id === "x")?.scope).toEqual(BLOG_DE);
  });

  it("refuses grant shapes that would blur sources", async () => {
    const bad: [string, unknown][] = [
      ["missing source", { project: "blog", locale: "*" }],
      ["ALL_SOURCES instead of *", { project: "blog", source: "all", locale: "*" }],
      ["source in every project", { project: "*", source: "mobile", locale: "*" }],
      ["source in shared layers", { project: "shared", source: "mobile", locale: "*" }],
      ["source wildcard in a pattern", { project: "blog", source: "mob*", locale: "*" }],
      ["number source", { project: "blog", source: 5, locale: "*" }],
    ];
    for (const [name, value] of bad) {
      const answer = await call("POST", "/api/people", { email: EDITOR.email, name: "Roberta", grants: [value] });
      expect(answer.status, name).toBe(400);
    }
    expect((await stateOf()).people.find((p) => p.email === EDITOR.email)).toBeUndefined();
    const ok = await setGrants([{ project: "blog", source: "mobile", locale: "de-de" }]);
    expect((ok.body as unknown as EverythingAnswer).people.find((p) => p.email === EDITOR.email)?.grants).toEqual([
      { project: "blog", source: "mobile", locale: "de-DE" },
    ]);
  });

  describe("deleted projects", () => {
    const BOB = { email: "bob@example.com", name: "Bob" };
    const CAROL = { email: "carol@example.com", name: "Carol" };
    const renamed = (name: string) =>
      ({ kind: "project", value: project("blog", ["de-DE", "ja-JP"], { name, sources: SOURCES }) }) as const;
    const deleted = /The project id blog was deleted and can't be used again/;

    it("retires a deleted project's id, even for a draft or request made before the deletion was published", async () => {
      await seed();
      await setGrants([{ project: "*", source: "*", locale: "*" }], APPROVER.email);
      user = EDITOR;
      await remove("project:blog");
      const deletion = ((await call("POST", "/api/requests", { refs: ["project:blog"] })).body as unknown as EverythingAnswer).requests[0];
      user = BOB;
      await draft(renamed("Books"));
      const edit = ((await call("POST", "/api/requests", { refs: ["project:blog"] })).body as unknown as EverythingAnswer).requests.find(
        (r) => r.by === BOB.email,
      );
      user = CAROL;
      await draft(renamed("Bookshop"));

      user = APPROVER;
      // Bob's request and Carol's draft arrived after the deletion was requested, so the approver confirms them.
      const seen = await stateOf();
      const changes = await changesOf(deletion?.id);
      const impact = deletionImpact(seen, changes, deletion?.id);
      expect(impact?.closes.map((r) => r.id)).toEqual([edit?.id]);
      expect(impact?.drafts.map((d) => d.by)).toEqual([CAROL.email]);
      const confirm = await previewDigest(seen.workspace, changes, impact);
      expect((await call("POST", `/api/requests/${deletion?.id}/approve`, { confirm })).status).toBe(200);
      const state = await stateOf();
      expect(state.workspace.projects.blog).toBeUndefined();
      expect(state.retiredSources).toEqual([
        { project: "blog", source: "default" },
        { project: "blog", source: "docs" },
        { project: "blog", source: "mobile" },
      ]);

      // Carol's rename went with the project, and Bob's request was closed with the reason.
      expect(state.drafts).toEqual([]);
      expect(state.requests.find((r) => r.id === edit?.id)).toMatchObject({ status: "closed", settledBy: APPROVER.email });
      expect((await call("POST", `/api/requests/${edit?.id}/approve`, {})).status).toBe(409);
      const again = await draft({ kind: "project", value: project("blog", ["de-DE"]) });
      expect(again.status).toBe(400);
      expect(again.body.error).toMatch(deleted);
      expect((await stateOf()).workspace.projects.blog).toBeUndefined();
      // Other projects keep working.
      expect((await tryPublish(at("www", "de-DE"))).status).toBe(200);
    });

    it("deletes a deleted project's entries with it, and lets its stored grants publish nothing", async () => {
      await seed();
      await draft({ kind: "rule", value: rule("m-left", "voice", MOBILE_DE, "Be brief.") });
      await draft({ kind: "rule", value: rule("g", "global", GLOBAL, "Shared.") });
      await publishAll();
      await remove("project:blog");
      await publishAll();
      const ws = (await stateOf()).workspace;
      expect([...ws.rules, ...ws.terms].map((e) => e.id)).toEqual(["g"]);
      await setGrants([
        { project: "blog", source: "mobile", locale: "*" },
        { project: "blog", source: "*", locale: "*" },
      ]);
      user = EDITOR;
      // Nothing new can land there either: the id can't come back, so neither can its layers.
      expect((await draft({ kind: "project", value: project("blog", ["de-DE"]) })).status).toBe(400);
      expect((await tryPublish(MOBILE_DE)).status).toBe(409);
      expect((await stateOf()).drafts).toEqual([]);
      expect((await tryPublish(at("www", "de-DE"))).status).toBe(403);
    });

    it("still lets one draft delete and add back a project before it's published", async () => {
      await seed();
      await remove("project:blog");
      expect((await draft(renamed("Books"))).status).toBe(200);
      expect((await publishAll()).status).toBe(200);
      const state = await stateOf();
      expect(state.workspace.projects.blog?.name).toBe("Books");
      expect(state.retiredSources).toEqual([]);
    });

    it("still retires only the deleted source when the project stays", async () => {
      await seed();
      await draft({ kind: "project", value: project("blog", ["de-DE", "ja-JP"], { sources: SOURCES.slice(0, 2) }) });
      expect((await publishAll()).status).toBe(200);
      expect((await stateOf()).retiredSources).toEqual([{ project: "blog", source: "docs" }]);
      await setGrants([{ project: "blog", source: "*", locale: "*" }]);
      user = EDITOR;
      expect((await tryPublish(BLOG_DE)).status).toBe(200);
      expect(
        (await draft({ kind: "project", value: project("blog", ["de-DE", "ja-JP"], { name: "Renamed", sources: SOURCES.slice(0, 2) }) }))
          .status,
      ).toBe(200);
      expect((await call("POST", "/api/publish", { refs: ["project:blog"] })).status).toBe(200);
    });
  });
});

describe("approval previews", () => {
  const SOURCES = [
    { id: "default", name: "Help center" },
    { id: "mobile", name: "Mobile app" },
  ];
  const MOBILE_DE = at("blog", "de-DE", "mobile");
  const stateOf = async () => (await call("GET", "/api/everything")).body as unknown as EverythingAnswer;

  /** Editor asks to override the project's "cart" for the mobile source. */
  async function requestOverride() {
    await draft({ kind: "project", value: project("blog", ["de-DE", "ja-JP"], { sources: SOURCES }) });
    await draft({ kind: "term", value: term("blog-cart", BLOG_DE, "cart", "Warenkorb") });
    await publishAll();
    user = EDITOR;
    await draft({ kind: "term", value: term("mobile-cart", MOBILE_DE, "cart", "Korb") });
    const requested = await call("POST", "/api/requests", { refs: ["term:mobile-cart"] });
    user = ADMIN;
    const state = requested.body as unknown as EverythingAnswer;
    const [request] = state.requests;
    if (!request) throw new Error("no request");
    return { request: { ...request, changes: await changesOf(request.id) }, workspace: state.workspace };
  }

  it("stores what the request would publish when it was made", async () => {
    const { request, workspace } = await requestOverride();
    expect(request.preview).toBe(await previewDigest(workspace, request.changes));
    expect(previewChanges(workspace, request.changes)).toEqual([
      {
        project: "blog",
        source: "mobile",
        locale: "de-DE",
        removed: [{ list: "preferredTranslations", source: "cart", entry: "Warenkorb" }],
        added: [{ list: "preferredTranslations", source: "cart", entry: "Korb" }],
      },
    ]);
  });

  it("approves without confirming again when inherited entries elsewhere changed", async () => {
    const { request } = await requestOverride();
    await draft({ kind: "term", value: term("blog-ja", at("blog", "ja-JP"), "cart", "カート") });
    await publishAll();
    expect((await call("POST", `/api/requests/${request.id}/approve`, {})).status).toBe(200);
  });

  it("needs a fresh confirmation once inherited entries change what the request publishes, keeping the edits", async () => {
    const { request } = await requestOverride();
    await draft({ kind: "term", value: term("blog-cart", BLOG_DE, "cart", "Einkaufswagen") });
    await publishAll();
    const before = await stateOf();

    const unconfirmed = await call("POST", `/api/requests/${request.id}/approve`, {});
    expect(unconfirmed.status).toBe(409);
    expect(unconfirmed.body.error).toMatch(/Inherited entries or inflection rules changed since this request was made/);
    const stale = await call("POST", `/api/requests/${request.id}/approve`, { confirm: request.preview });
    expect(stale.status).toBe(409);
    expect((await call("POST", `/api/requests/${request.id}/approve`, { confirm: "made-up" })).status).toBe(409);
    const after = await stateOf();
    expect(after.workspace).toEqual(before.workspace);
    expect(after.releases).toEqual(before.releases);
    expect(after.events).toEqual(before.events);
    expect(after.requests).toEqual(before.requests);
    expect(after.requests[0]).toMatchObject({ status: "pending", preview: request.preview });
    expect(await changesOf(request.id)).toEqual(request.changes);

    // The new diff replaces Einkaufswagen, not Warenkorb.
    const now = previewChanges(before.workspace, request.changes);
    expect(now[0]?.removed).toMatchObject([{ entry: "Einkaufswagen" }]);
    const confirm = await previewDigest(before.workspace, request.changes);
    const approved = await call("POST", `/api/requests/${request.id}/approve`, { confirm });
    expect(approved.status).toBe(200);
    const ws = (approved.body as unknown as EverythingAnswer).workspace;
    expect(ws.terms.find((t) => t.id === "mobile-cart")?.translation).toBe("Korb");
  });

  it("asks again when inflection rules moved under a request that uses them", async () => {
    await draft({ kind: "project", value: project("blog", ["de-DE"]) });
    await draft({ kind: "inflection", value: inflection("en", { words: [["child", "children"]] }) });
    await publishAll();
    user = EDITOR;
    await draft({ kind: "term", value: term("child", BLOG_DE, "child", "Kind", { inflections: true }) });
    const requested = await call("POST", "/api/requests", { refs: ["term:child"] });
    const [request] = (requested.body as unknown as EverythingAnswer).requests;
    if (!request) throw new Error("no request");
    user = ADMIN;
    const changes = await changesOf(request.id);
    expect(previewChanges((requested.body as unknown as EverythingAnswer).workspace, changes)[0]?.added).toContainEqual({
      list: "inflectionRules",
      rule: { language: "en", words: ["child", "children"] },
    });
    await draft({ kind: "inflection", value: inflection("en", { words: [["child", "kids"]] }) });
    await publishAll();
    const refused = await call("POST", `/api/requests/${request.id}/approve`, {});
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatch(/inflection rules changed/);
    const confirm = await previewDigest((await stateOf()).workspace, changes);
    expect((await call("POST", `/api/requests/${request.id}/approve`, { confirm })).status).toBe(200);
  });

  it("approves with a confirmation even when nothing changed", async () => {
    const { request } = await requestOverride();
    expect((await call("POST", `/api/requests/${request.id}/approve`, { confirm: request.preview })).status).toBe(200);
  });

  it("needs a confirmation for a request stored without a preview", async () => {
    const { request, workspace } = await requestOverride();
    await db.batch([{ sql: "UPDATE requests SET preview = '' WHERE id = ?", params: [request.id] }]);
    const refused = await call("POST", `/api/requests/${request.id}/approve`, {});
    expect(refused.status).toBe(409);
    expect((await stateOf()).requests[0]?.status).toBe("pending");
    const confirm = await previewDigest(workspace, request.changes);
    expect((await call("POST", `/api/requests/${request.id}/approve`, { confirm })).status).toBe(200);
  });

  it("refuses a confirmation that isn't text", async () => {
    const { request } = await requestOverride();
    expect((await call("POST", `/api/requests/${request.id}/approve`, { confirm: 5 })).status).toBe(400);
  });

  it("refuses a confirmation that went stale when inherited entries moved again", async () => {
    const { request } = await requestOverride();
    await draft({ kind: "term", value: term("blog-cart", BLOG_DE, "cart", "Einkaufswagen") });
    const { body } = await publishAll();
    const seen = await previewDigest((body as unknown as EverythingAnswer).workspace, request.changes);
    await draft({ kind: "term", value: term("blog-cart", BLOG_DE, "cart", "Wagen") });
    await publishAll();
    expect((await call("POST", `/api/requests/${request.id}/approve`, { confirm: seen })).status).toBe(409);
  });

  it("refuses a confirmation of a moved preview once inherited entries moved back", async () => {
    const { request } = await requestOverride();
    await draft({ kind: "term", value: term("blog-cart", BLOG_DE, "cart", "Einkaufswagen") });
    const { body } = await publishAll();
    const seen = await previewDigest((body as unknown as EverythingAnswer).workspace, request.changes);
    await draft({ kind: "term", value: term("blog-cart", BLOG_DE, "cart", "Warenkorb") });
    await publishAll();
    expect((await call("POST", `/api/requests/${request.id}/approve`, { confirm: seen })).status).toBe(409);
    expect((await call("POST", `/api/requests/${request.id}/approve`, {})).status).toBe(200);
  });
});

describe("service accounts", () => {
  const SOURCES = [
    { id: "default", name: "Help center" },
    { id: "mobile", name: "Mobile app" },
  ];
  const MOBILE_DE = at("blog", "de-DE", "mobile");
  const WWW_DE = at("www", "de-DE");
  const stateOf = async () => (await call("GET", "/api/everything")).body as unknown as EverythingAnswer;
  const grant = (project: string, source: string, locale: string, permissions: string[]) => ({ project, source, locale, permissions });
  const asBot = (key: string, method: string, path: string, body?: unknown) => call(method, path, body, { authorization: `Bearer ${key}` });
  const submit = (key: string, items: unknown[], note?: string) => asBot(key, "POST", "/api/v1/requests", { items, note });
  const add = (value: Entity) => ({ after: value });
  const update = (id: string, body: object) => call("POST", `/api/service-accounts/${id}`, body);
  type Caller = (method: string, path: string, body?: unknown) => ReturnType<typeof call>;
  /** Calls as the account with its first key, or through a newly linked machine identity that sends no Authorization header. */
  async function callerFor(via: "key" | "identity", account: { id: string; key: string }): Promise<Caller> {
    if (via === "key") return (method, path, body) => asBot(account.key, method, path, body);
    const machine: MachineIdentity = { machine: `${crypto.randomUUID().replaceAll("-", "")}.access` };
    expect(
      (await call("POST", `/api/service-accounts/${account.id}/identities`, { name: "Deploy", subject: machine.machine })).status,
    ).toBe(200);
    return async (method, path, body) => {
      const person = user;
      user = machine;
      try {
        return await call(method, path, body);
      } finally {
        user = person;
      }
    };
  }

  async function seed() {
    await draft({ kind: "project", value: project("blog", ["de-DE", "ja-JP"], { sources: SOURCES }) });
    await draft({ kind: "project", value: project("www", ["de-DE", "fr-FR"]) });
    await draft({ kind: "term", value: term("blog-cart", BLOG_DE, "cart", "Warenkorb") });
    await publishAll();
  }

  it("lets only admins manage service accounts, and never shows a token again", async () => {
    await seed();
    user = EDITOR;
    expect((await call("POST", "/api/service-accounts", { name: "CI", grants: readGrant("blog") })).status).toBe(403);
    user = ADMIN;
    const created = await createAccount("CI", readGrant("blog"));
    user = EDITOR;
    expect((await update(created.id, { name: "CI", grants: [], disabled: true })).status).toBe(403);
    expect((await call("POST", `/api/service-accounts/${created.id}/keys`, { name: "Mine" })).status).toBe(403);
    expect((await call("POST", `/api/service-accounts/${created.id}/identities`, { name: "Mine", subject: "a.access" })).status).toBe(403);
    expect((await call("POST", `/api/service-accounts/${created.id}/credentials/${created.keyId}/revoke`, {})).status).toBe(403);

    const state = await stateOf();
    expect(state.serviceAccounts).toEqual([{ id: created.id, name: "CI", grants: readGrant("blog"), disabled: false }]);
    expect(state.credentials).toMatchObject([{ id: created.keyId, account: created.id, kind: "key", name: "First key", revokedAt: null }]);
    const visible = JSON.stringify(state);
    expect(visible).not.toContain(created.key);
    expect(visible).not.toContain(await sha256(created.key));
    // Disable, never delete.
    user = ADMIN;
    expect((await call("POST", `/api/service-accounts/${created.id}/delete`, {})).status).toBe(404);
    expect((await call("DELETE", `/api/service-accounts/${created.id}`)).status).toBe(405);
    expect((await update("00000000-0000-0000-0000-000000000000", { name: "x", grants: [], disabled: false })).status).toBe(404);
  });

  it("validates grants, permissions and names", async () => {
    const refused = [
      { name: "CI", grants: [grant("blog", "*", "*", ["publish"])] },
      { name: "CI", grants: [grant("blog", "*", "*", [])] },
      { name: "CI", grants: [{ project: "blog", source: "*", locale: "*" }] },
      { name: "CI", grants: [grant("blog", "*", "de-DE", ["glossary:read"])] },
      { name: "CI", grants: [grant("blog", "*", ALL_LOCALES, ["usage:read"])] },
      { name: "CI", grants: [grant("blog", "all", "*", ["glossary:draft"])] },
      { name: "CI", grants: [grant("*", "mobile", "*", ["glossary:draft"])] },
      { name: "CI", grants: "everything" },
      { name: " ", grants: [] },
    ];
    for (const body of refused) expect((await call("POST", "/api/service-accounts", body)).status, JSON.stringify(body)).toBe(400);
    expect((await stateOf()).serviceAccounts).toEqual([]);

    const { id } = await createAccount("CI", [
      grant("blog", "*", "de-de", ["translate", "glossary:draft", "translate"]),
      grant("shared", "*", ALL_LOCALES, ["glossary:draft"]),
    ]);
    expect((await stateOf()).serviceAccounts[0]?.grants).toEqual([
      grant("blog", "*", "de-DE", ["translate", "glossary:draft"]),
      grant("shared", "*", ALL_LOCALES, ["glossary:draft"]),
    ]);
    expect((await update(id, { name: "CI", grants: [], disabled: "yes" })).status).toBe(400);
  });

  it("gives one account different permissions in two projects", async () => {
    await seed();
    const ci = await createAccount("Shared CI", [
      grant("blog", "default", "*", ["glossary:read"]),
      grant("www", "*", "de-DE", ["glossary:draft"]),
    ]);
    expect((await fetchBundle("/api/v1/glossaries/blog/default", ci.key)).body).toMatchObject({ project: "blog", release: 1 });
    const www = await fetchBundle("/api/v1/glossaries/www/default", ci.key);
    expect(www.status).toBe(404);
    expect(www.body.error).toBe("No glossary www/default for this service account");
    expect((await fetchBundle("/api/v1/glossaries/ghost/default", ci.key)).body.error).toBe(
      "No glossary ghost/default for this service account",
    );

    expect((await submit(ci.key, [add({ kind: "term", value: term("www-cart", WWW_DE, "cart", "Warenkorb") })])).status).toBe(200);
    expect((await submit(ci.key, [add({ kind: "rule", value: rule("w", "w", at("www", "de-DE", "default"), "x") })])).status).toBe(200);
    for (const scope of [BLOG_DE, at("blog", "de-DE", "default"), at("www", "fr-FR"), at("www", ALL_LOCALES)]) {
      const tried = await submit(ci.key, [add({ kind: "rule", value: rule("r", "r", scope, "x") })]);
      expect(tried.status, JSON.stringify(scope)).toBe(403);
    }
  });

  it("parses a service account's entries like a person's, matching flags and extra translations included", async () => {
    await seed();
    const ci = await createAccount("CI", [grant("www", "*", "*", ["glossary:draft"])]);
    const flagged = {
      ...term("w-dc", WWW_DE, "data center", "Rechenzentrum"),
      otherTranslations: ["Datencenter"],
      ignoreCase: true,
      inflections: true,
      warnOnly: false,
    };
    const dntEntry = { ...dnt("w-api", at("www", ALL_LOCALES), "API"), ignoreCase: true, warnOnly: true };
    const id = String((await submit(ci.key, [add({ kind: "term", value: flagged }), add({ kind: "dnt", value: dntEntry })])).body.id);
    const [request] = (await stateOf()).requests;
    expect(request?.id).toBe(id);
    expect((await changesOf(id)).map((c) => c.after?.value)).toEqual([flagged, dntEntry]);

    for (const [value, field] of [
      [{ ...flagged, ignoreCase: "yes" }, /term.ignoreCase/],
      [{ ...flagged, otherTranslations: [""] }, /term.otherTranslations\[0\]/],
      [{ ...flagged, translation: " " }, /term.translation/],
    ] as const) {
      const bot = await submit(ci.key, [add({ kind: "term", value } as Entity)]);
      const person = await draft({ kind: "term", value } as Entity);
      expect(bot.status).toBe(400);
      expect(bot.body.error).toMatch(field);
      expect(bot.body.error).toBe(person.body.error);
    }
  });

  it("keeps several accounts in one project apart", async () => {
    await seed();
    const reader = await createAccount("Reader", readGrant("blog"));
    const both = [grant("blog", "*", "*", ["glossary:read", "glossary:draft"])];
    const drafter = await createAccount("Drafter", both);
    const translator = await createAccount("Translator", [grant("*", "*", "*", ["translate"])]);
    const tryDraft = (key: string, id: string) => submit(key, [add({ kind: "rule", value: rule(id, id, BLOG, "x") })]);

    expect((await fetchBundle("/api/v1/glossaries/blog/default", reader.key)).status).toBe(200);
    expect((await fetchBundle("/api/v1/glossaries/blog/default", drafter.key)).status).toBe(200);
    // translate never returns glossary content, nor drafts it.
    expect((await fetchBundle("/api/v1/glossaries/blog/default", translator.key)).status).toBe(404);
    expect((await tryDraft(translator.key, "t")).status).toBe(403);
    expect((await tryDraft(reader.key, "t")).status).toBe(403);
    expect((await tryDraft(drafter.key, "t")).status).toBe(200);

    const fresh = String((await call("POST", `/api/service-accounts/${reader.id}/keys`, { name: "Second" })).body.secret);
    await call("POST", `/api/service-accounts/${reader.id}/credentials/${reader.keyId}/revoke`, {});
    expect((await fetchBundle("/api/v1/glossaries/blog/default", reader.key)).status).toBe(401);
    expect((await fetchBundle("/api/v1/glossaries/blog/default", fresh)).status).toBe(200);
    expect((await fetchBundle("/api/v1/glossaries/blog/default", drafter.key)).status).toBe(200);

    await update(drafter.id, { name: "Drafter", grants: both, disabled: true });
    expect((await fetchBundle("/api/v1/glossaries/blog/default", drafter.key)).status).toBe(401);
    expect((await tryDraft(drafter.key, "u")).status).toBe(401);
    expect((await fetchBundle("/api/v1/glossaries/blog/default", fresh)).status).toBe(200);
    await update(drafter.id, { name: "Drafter", grants: [grant("blog", "*", "*", ["glossary:read"])], disabled: false });
    expect((await fetchBundle("/api/v1/glossaries/blog/default", drafter.key)).status).toBe(200);
    expect((await tryDraft(drafter.key, "u")).status).toBe(403);
    expect((await stateOf()).events.slice(0, 4).map((e) => e.title)).toEqual([
      "Inger enabled Drafter (service account)",
      "Inger disabled Drafter (service account)",
      "Inger revoked the key “First key” of Reader (service account)",
      "Inger added the key “Second” to Reader (service account)",
    ]);
  });

  it("keeps a source grant to its source and a deleted source's grant to nothing", async () => {
    await seed();
    const mobile = await createAccount("Mobile CI", [
      grant("blog", "mobile", "*", ["glossary:read"]),
      grant("blog", "mobile", "de-DE", ["glossary:draft"]),
    ]);
    expect((await fetchBundle("/api/v1/glossaries/blog/mobile", mobile.key)).body).toMatchObject({ project: "blog", source: "mobile" });
    expect((await fetchBundle("/api/v1/glossaries/blog/default", mobile.key)).status).toBe(404);
    expect((await submit(mobile.key, [add({ kind: "term", value: term("m1", MOBILE_DE, "tap", "tippen") })])).status).toBe(200);
    for (const scope of [
      BLOG_DE,
      BLOG,
      at("blog", "de-DE", "default"),
      at("blog", "ja-JP", "mobile"),
      at("blog", ALL_LOCALES, "mobile"),
      SHARED_DE,
    ]) {
      expect((await submit(mobile.key, [add({ kind: "rule", value: rule("r", "r", scope, "x") })])).status, JSON.stringify(scope)).toBe(
        403,
      );
    }
    // Project settings belong to the project, not the source.
    const settings = project("blog", ["de-DE", "ja-JP"], { name: "Renamed", sources: SOURCES });
    expect((await submit(mobile.key, [add({ kind: "project", value: settings })])).status).toBe(403);

    await draft({ kind: "project", value: project("blog", ["de-DE", "ja-JP"], { sources: SOURCES.slice(0, 1) }) });
    await publishAll();
    const gone = await submit(mobile.key, [add({ kind: "term", value: term("m2", MOBILE_DE, "swipe", "wischen") })]);
    expect(gone).toEqual({ status: 403, body: { error: "This service account can't draft term:m2", code: "DRAFT_NOT_ALLOWED" } });
    expect((await fetchBundle("/api/v1/glossaries/blog/mobile", mobile.key)).status).toBe(410);
  });

  it("answers a missing, unknown or disabled token the same way", async () => {
    await seed();
    const grants = [grant("*", "*", "*", ["glossary:read", "glossary:draft"])];
    const ci = await createAccount("CI", grants);
    const pending = await submit(ci.key, [add({ kind: "rule", value: rule("r", "r", BLOG, "x") })]);
    await update(ci.id, { name: "CI", grants, disabled: true });
    const tries = (headers: Record<string, string>) =>
      Promise.all([
        call("GET", "/api/v1/glossaries/blog/default", undefined, headers),
        call("POST", "/api/v1/requests", { items: [] }, headers),
        call("POST", `/api/v1/requests/${String(pending.body.id)}/withdraw`, {}, headers),
      ]);
    const expected = { status: 401, body: { error: "Send a service account key as a Bearer token" } };
    for (const headers of [
      {},
      { authorization: "Bearer wrong" },
      { authorization: `Bearer ${ci.key}` },
      { authorization: `Basic ${ci.key}` },
    ]) {
      expect(await tries(headers), JSON.stringify(headers)).toEqual([expected, expected, expected]);
    }
  });

  it("turns glossary:draft into approval requests, never drafts in the shared pool", async () => {
    await seed();
    user = EDITOR;
    await draft({ kind: "rule", value: rule("human", "human", WWW_DE, "Mine.") });
    user = ADMIN;
    const ci = await createAccount("WWW CI", [grant("www", "*", "*", ["glossary:draft"]), grant("blog", "*", "de-DE", ["glossary:draft"])]);
    const before = await stateOf();

    const items = [add({ kind: "term", value: term("www-cart", WWW_DE, "cart", "Warenkorb") }), { ref: "term:blog-cart", after: null }];
    const answer = await submit(ci.key, items, "From CI");
    expect(answer.status).toBe(200);
    expect(Object.keys(answer.body).sort()).toEqual(["id", "status"]);
    expect(answer.body.status).toBe("pending");

    const after = await stateOf();
    expect(after.drafts).toEqual(before.drafts);
    expect(after.workspace).toEqual(before.workspace);
    expect(after.requests).toMatchObject([
      {
        id: answer.body.id,
        by: `service-account:${ci.id}`,
        note: "From CI",
        status: "pending",
        changeCount: 2,
        scopes: [WWW_DE, BLOG_DE],
      },
    ]);
    expect(await changesOf(String(answer.body.id))).toMatchObject([{ ref: "term:www-cart" }, { ref: "term:blog-cart", after: null }]);
    expect(after.events[0]).toMatchObject({ by: `service-account:${ci.id}`, title: "WWW CI (service account) asked to publish 2 changes" });

    // The people routes' checks still apply: no-ops, unknown deletes, layer moves, missing sources, counts and sizes.
    expect((await submit(ci.key, [add({ kind: "term", value: term("blog-cart", BLOG_DE, "cart", "Warenkorb") })])).status).toBe(400);
    expect((await submit(ci.key, [{ ref: "rule:never-existed", after: null }])).body).toEqual({
      error: "This service account can't draft rule:never-existed",
      code: "DRAFT_NOT_ALLOWED",
    });
    const moved = await submit(ci.key, [add({ kind: "term", value: term("blog-cart", WWW_DE, "cart", "Korb") })]);
    expect(moved.status).toBe(400);
    expect(moved.body.error).toMatch(/another layer/);
    expect((await submit(ci.key, [add({ kind: "term", value: term("x", at("www", "de-DE", "nope"), "a", "b") })])).body.error).toMatch(
      /no source nope/,
    );
    expect((await submit(ci.key, [])).status).toBe(400);
    const many = Array.from({ length: 5001 }, (_, i) => add({ kind: "rule", value: rule(`r${i}`, `r${i}`, WWW_DE, "x") }));
    expect((await submit(ci.key, many)).status).toBe(400);
    const huge = "語".repeat(100_000);
    const big = ["de-DE", "fr-FR", ALL_LOCALES]
      .flatMap((loc) => [at("www", loc), at("www", loc, "default")])
      .map((scope) => add({ kind: "readme", value: { scope, body: huge } }))
      .concat(add({ kind: "rule", value: rule("big", "big", WWW_DE, huge.slice(0, 50_000)) }));
    expect((await submit(ci.key, big)).status).toBe(413);
    expect((await submit(ci.key, [{ after: { kind: "term", value: { id: "bad" } } }])).status).toBe(400);
    expect((await stateOf()).requests).toHaveLength(1);
  });

  it("lets a service account withdraw only its own pending requests", async () => {
    await seed();
    const grants = [grant("www", "*", "*", ["glossary:draft"])];
    const a = await createAccount("A", grants);
    const b = await createAccount("B", grants);
    const mine = String((await submit(a.key, [add({ kind: "rule", value: rule("a", "a", WWW_DE, "x") })])).body.id);
    const theirs = String((await submit(b.key, [add({ kind: "rule", value: rule("b", "b", WWW_DE, "x") })])).body.id);
    user = EDITOR;
    await draft({ kind: "rule", value: rule("p", "p", WWW_DE, "x") });
    const person = (await call("POST", "/api/requests", { refs: ["rule:p"] })).body.requests as { id: string; by: string }[];
    const personal = person.find((r) => r.by === EDITOR.email)?.id ?? "";
    // People can't withdraw a service account's request either.
    expect((await call("POST", `/api/requests/${theirs}/withdraw`, {})).status).toBe(403);
    user = ADMIN;

    const missing = { status: 404, body: { error: "This service account has no such request", code: "REQUEST_NOT_FOUND" } };
    for (const id of [theirs, personal, "00000000-0000-0000-0000-000000000000"]) {
      expect(await asBot(a.key, "POST", `/api/v1/requests/${id}/withdraw`, {}), id).toEqual(missing);
    }
    const drafts = (await stateOf()).drafts;
    expect(await asBot(a.key, "POST", `/api/v1/requests/${mine}/withdraw`, {})).toEqual({
      status: 200,
      body: { id: mine, status: "withdrawn" },
    });
    expect((await asBot(a.key, "POST", `/api/v1/requests/${mine}/withdraw`, {})).status).toBe(409);
    const state = await stateOf();
    expect(state.drafts).toEqual(drafts);
    expect(state.requests.find((r) => r.id === mine)).toMatchObject({ status: "withdrawn", settledBy: `service-account:${a.id}` });
    expect(
      state.requests
        .filter((r) => r.status === "pending")
        .map((r) => r.id)
        .sort(),
    ).toEqual([theirs, personal].sort());
    expect(state.events[0]?.title).toBe("A (service account) withdrew a request");
  });

  it("leaves publishing, approving, model settings and accounts to people, for keys and machine identities alike", async () => {
    await seed();
    const all = await createAccount("Everything", [grant("*", "*", "*", ["translate", "glossary:read", "glossary:draft", "usage:read"])]);
    const machine: MachineIdentity = { machine: "e367826f93b8d71185e03fe518aff3b4.access" };
    expect((await call("POST", `/api/service-accounts/${all.id}/identities`, { name: "Deploy", subject: machine.machine })).status).toBe(
      200,
    );
    const id = String((await submit(all.key, [add({ kind: "rule", value: rule("r", "r", WWW_DE, "x") })], "Please")).body.id);
    const credentialsBefore = (await stateOf()).credentials;
    const peoplePaths = [
      ["GET", "/api/everything", undefined],
      ["GET", `/api/requests/${id}`, undefined],
      ["POST", "/api/drafts", { items: [add({ kind: "rule", value: rule("s", "s", WWW_DE, "x") })] }],
      ["POST", "/api/publish", { refs: ["rule:r"] }],
      ["POST", "/api/requests", { refs: ["rule:r"] }],
      ["POST", `/api/requests/${id}/approve`, {}],
      ["POST", `/api/requests/${id}/approve`, { confirm: "any preview" }],
      ["POST", `/api/requests/${id}/return`, { comment: "x" }],
      ["POST", "/api/reviews/keep", { flags: [{ ref: "rule:r", at: "x" }] }],
      ["POST", "/api/projects/www/pin", { release: 1 }],
      ["POST", "/api/service-accounts", { name: "More", grants: [] }],
      ["POST", `/api/service-accounts/${all.id}`, { name: "Everything", grants: [], disabled: true }],
      ["POST", `/api/service-accounts/${all.id}/keys`, { name: "More" }],
      ["POST", `/api/service-accounts/${all.id}/identities`, { name: "More", subject: "other.access" }],
      ["POST", `/api/service-accounts/${all.id}/credentials/${all.keyId}/revoke`, {}],
      ["POST", "/api/model-settings", { scope: WWW_DE, settings: { maxTokens: 1024 }, revision: 0 }],
      ["POST", "/api/model-prices", { model: "alpha", price: { inputPerMillion: 1, outputPerMillion: 2 } }],
      ["POST", "/api/model-prices/refresh", {}],
      ["POST", "/api/people", { email: "x@example.com", name: "X", grants: [] }],
    ] as const;
    const machinePaths = [
      "/api/v1/publish",
      `/api/v1/requests/${id}/approve`,
      `/api/v1/requests/${id}/return`,
      "/api/v1/reviews/keep",
      "/api/v1/model-settings",
      "/api/v1/service-accounts",
      `/api/v1/service-accounts/${all.id}/keys`,
    ];
    // A key, then the linked identity with no Authorization header. The glossary shows each was accepted.
    for (const [as, headers] of [
      [null, { authorization: `Bearer ${all.key}` }],
      [machine, {}],
    ] as const) {
      user = as;
      expect((await call("GET", "/api/v1/glossaries/blog/default", undefined, headers)).status).toBe(200);
      for (const [method, path, body] of peoplePaths) {
        expect((await call(method, path, body, headers)).status, `${path} as ${as ? "identity" : "key"}`).toBe(401);
      }
      for (const path of machinePaths) {
        expect((await call("POST", path, {}, headers)).status, `${path} as ${as ? "identity" : "key"}`).toBe(404);
      }
      expect((await call("GET", "/api/v1/requests", undefined, headers)).status).toBe(405);
      expect((await call("GET", `/api/v1/requests/${id}`, undefined, headers)).status).toBe(404);
    }

    user = ADMIN;
    const after = await stateOf();
    expect(after.requests).toMatchObject([{ id, status: "pending" }]);
    expect(after.credentials).toEqual(credentialsBefore.map((c) => ({ ...c, lastUsedAt: expect.any(String) as string })));
    expect(after.serviceAccounts).toMatchObject([{ id: all.id, disabled: false }]);
    expect(after.modelSettings).toEqual([]);
    const approved = await call("POST", `/api/requests/${id}/approve`, {});
    expect(approved.status).toBe(200);
    expect((approved.body as unknown as EverythingAnswer).events[0]).toMatchObject({
      by: ADMIN.email,
      title: "Inger approved and published www 2",
      detail: "Requested by Everything (service account) · Please",
    });
  });

  it.each(["key", "identity"] as const)(
    "lets a service account ask for inflection rules only with a grant on Shared for every locale, and never publish them (%s)",
    async (via) => {
      await seed();
      const rules = add({ kind: "inflection", value: inflection("en", { words: [["child", "children"]] }) });
      for (const grants of [
        [grant("shared", "*", "de-DE", ["glossary:draft"])],
        [grant("www", "*", "*", ["glossary:draft"])],
        [grant("shared", "*", "*", ["glossary:read"])],
      ]) {
        const narrow = await callerFor(via, await createAccount("Narrow", grants));
        expect((await narrow("POST", "/api/v1/requests", { items: [rules] })).body).toEqual({
          error: "This service account can't draft inflection:en",
          code: "DRAFT_NOT_ALLOWED",
        });
      }
      // The rules live in Shared's All-locales layer, so a grant on that layer is enough, as is one on every project.
      for (const grants of [[grant("shared", "*", ALL_LOCALES, ["glossary:draft"])], [grant("*", "*", "*", ["glossary:draft"])]]) {
        const wide = await callerFor(via, await createAccount("Wide", grants));
        expect((await wide("POST", "/api/v1/requests", { items: [rules] })).body.status).toBe("pending");
      }
      const ci = await callerFor(via, await createAccount("Rules CI", [grant("shared", "*", "*", ["glossary:draft"])]));
      const asked = await ci("POST", "/api/v1/requests", { items: [rules] });
      expect(asked.body.status).toBe("pending");
      const id = String(asked.body.id);
      user = null;
      for (const [path, body] of [
        [`/api/requests/${id}/approve`, {}],
        [`/api/v1/requests/${id}/approve`, {}],
        ["/api/publish", { refs: ["inflection:en"] }],
        ["/api/v1/publish", { refs: ["inflection:en"] }],
      ] as const) {
        expect((await ci("POST", path, body)).status, path).toBe(path.startsWith("/api/v1/") ? 404 : 401);
      }
      // A person approves it only with the same grant on Shared for every locale.
      user = ADMIN;
      await call("POST", "/api/people", { email: EDITOR.email, name: "Roberta", grants: [{ project: "*", source: "*", locale: "de-DE" }] });
      user = EDITOR;
      expect((await call("POST", `/api/requests/${id}/approve`, {})).status).toBe(403);
      user = ADMIN;
      expect((await stateOf()).workspace.inflections).toEqual([]);
      expect((await call("POST", `/api/requests/${id}/approve`, {})).status).toBe(200);
      expect((await stateOf()).workspace.inflections).toMatchObject([{ language: "en", words: [["child", "children"]] }]);
    },
  );

  it("closes a service account's request when a publisher asks for changes, drafting nothing", async () => {
    await seed();
    const ci = await createAccount("WWW CI", [grant("www", "*", "*", ["glossary:draft"])]);
    const id = String((await submit(ci.key, [add({ kind: "rule", value: rule("r", "r", WWW_DE, "x") })])).body.id);
    const returned = (await call("POST", `/api/requests/${id}/return`, { comment: "Not this" })).body as unknown as EverythingAnswer;
    expect(returned.drafts).toEqual([]);
    expect(returned.requests).toMatchObject([{ id, status: "changes", comment: "Not this" }]);
    expect(returned.events[0]?.title).toBe("Inger asked WWW CI (service account) for changes");
  });

  it("disables without deleting, so the account's history keeps its name", async () => {
    await seed();
    const grants = [grant("blog", "*", "*", ["glossary:read", "glossary:draft"])];
    const ci = await createAccount("Blog CI", grants);
    await fetchBundle("/api/v1/glossaries/blog/default", ci.key);
    const id = String((await submit(ci.key, [add({ kind: "rule", value: rule("r", "r", BLOG, "x") })])).body.id);
    await update(ci.id, { name: "Blog CI", grants, disabled: true });
    expect((await asBot(ci.key, "POST", `/api/v1/requests/${id}/withdraw`, {})).status).toBe(401);

    const state = await stateOf();
    expect(state.serviceAccounts).toMatchObject([{ id: ci.id, name: "Blog CI", disabled: true, grants }]);
    expect(state.events.map((e) => e.title)).toEqual([
      "Inger disabled Blog CI (service account)",
      "Blog CI (service account) asked to publish 1 change",
      "Blog CI (service account) fetched blog · Help center release 1",
      "Inger added the key “First key” to Blog CI (service account)",
      "Inger created Blog CI (service account)",
      "Inger published blog · Help center 1, blog · Mobile app 1, www 1",
    ]);
    expect(state.events.filter((e) => e.by === `service-account:${ci.id}`)).toHaveLength(2);
    // Its pending request is still a person's call.
    expect((await call("POST", `/api/requests/${id}/approve`, {})).status).toBe(200);
  });

  it.each(["key", "identity"] as const)(
    "rebases only drafts saved after a service account's request when approving it, so older ones conflict (%s)",
    async (via) => {
      await seed();
      await draft({ kind: "rule", value: rule("old", "old", BLOG, "Published") });
      await draft({ kind: "rule", value: rule("new", "new", BLOG, "Published") });
      await publishAll();
      const ci = await callerFor(via, await createAccount("Blog CI", [grant("blog", "*", "*", ["glossary:draft"])]));
      const setAt = (ref: string, at: string) => db.batch([{ sql: "UPDATE drafts SET at = ? WHERE ref = ?", params: [at, ref] }]);
      await draft({ kind: "rule", value: rule("old", "old", BLOG, "Mine, from before") });
      await setAt("rule:old", "2000-01-01T00:00:00.000Z");
      const items = ["old", "new"].map((id) => add({ kind: "rule", value: rule(id, id, BLOG, "From CI") }));
      const id = String((await ci("POST", "/api/v1/requests", { items })).body.id);
      await draft({ kind: "rule", value: rule("new", "new", BLOG, "Mine, from after") });
      await setAt("rule:new", "2999-01-01T00:00:00.000Z");

      const approved = await call("POST", `/api/requests/${id}/approve`, {});
      expect(approved.status).toBe(200);
      expect((approved.body as unknown as EverythingAnswer).drafts).toMatchObject([
        { ref: "rule:old", before: { value: { instruction: "Published" } } },
        { ref: "rule:new", before: { value: { instruction: "From CI" } } },
      ]);
      const old = await call("POST", "/api/publish", { refs: ["rule:old"] });
      expect(old.status).toBe(409);
      expect(old.body.error).toMatch(/Someone published over/);
      expect((await call("POST", "/api/publish", { refs: ["rule:new"] })).status).toBe(200);
    },
  );

  it("records each newly fetched release once, attributed to the account, and serves the pinned release", async () => {
    await seed();
    const ci = await createAccount("Blog build", [grant("*", "*", "*", ["glossary:read"])]);
    await fetchBundle("/api/v1/glossaries/blog/default", ci.key);
    await fetchBundle("/api/v1/glossaries/blog/default", ci.key);
    await draft({ kind: "rule", value: rule("b", "b", BLOG, "x") });
    await publishAll();
    await call("POST", "/api/projects/blog/pin", { source: "default", release: 1 });
    expect((await fetchBundle("/api/v1/glossaries/blog/default", ci.key)).body.release).toBe(1);
    expect((await fetchBundle("/api/v1/glossaries/blog/default/releases/2", ci.key)).body.release).toBe(2);
    expect((await fetchBundle("/api/v1/glossaries/www/default", ci.key)).body.project).toBe("www");
    const state = await stateOf();
    expect(state.events.filter((e) => e.type === "delivery" && e.by.startsWith("service-account:")).map((e) => e.title)).toEqual([
      "Blog build (service account) fetched www release 1",
      "Blog build (service account) fetched blog · Help center release 2",
      "Blog build (service account) fetched blog · Help center release 1",
    ]);
    expect(state.sourceDelivery.find((d) => d.project === "blog" && d.source === "default")).toMatchObject({ pin: 1, fetchedRelease: 2 });
  });

  const wwwGrant = [grant("www", "*", "*", ["glossary:draft"])];
  const botRule = (key: string, id: string, scope = WWW_DE) => submit(key, [add({ kind: "rule", value: rule(id, id, scope, "x") })]);

  it("settles a bot request once when its withdraw races an approval", async () => {
    await seed();
    const ci = await createAccount("CI", wwwGrant);
    const id = String((await botRule(ci.key, "r")).body.id);
    const [withdrawn, approved] = await Promise.all([
      asBot(ci.key, "POST", `/api/v1/requests/${id}/withdraw`, {}),
      call("POST", `/api/requests/${id}/approve`, {}),
    ]);
    const state = await stateOf();
    const final = state.requests.find((r) => r.id === id)?.status;
    const published = state.workspace.rules.some((r) => r.id === "r");
    // Exactly one side wins, and what's published matches the final status.
    expect([withdrawn.status, approved.status].filter((s) => s === 200)).toHaveLength(1);
    expect(published).toBe(final === "approved");
  });

  it("refuses to approve a bot request whose source was deleted meanwhile", async () => {
    await seed();
    const ci = await createAccount("Mobile", [grant("blog", "mobile", "*", ["glossary:draft"])]);
    const id = String((await submit(ci.key, [add({ kind: "term", value: term("m1", MOBILE_DE, "tap", "tippen") })])).body.id);
    await draft({ kind: "project", value: project("blog", ["de-DE", "ja-JP"], { sources: SOURCES.slice(0, 1) }) });
    await publishAll();
    expect((await call("POST", `/api/requests/${id}/approve`, {})).status).toBeGreaterThanOrEqual(400);
    expect((await stateOf()).workspace.terms.some((t) => t.id === "m1")).toBe(false);
  });

  it("keeps one change per ref when a bot request repeats a ref", async () => {
    await seed();
    const ci = await createAccount("CI", wwwGrant);
    const answer = await submit(ci.key, [
      add({ kind: "rule", value: rule("d", "d", WWW_DE, "first") }),
      add({ kind: "rule", value: rule("d", "d", WWW_DE, "second") }),
    ]);
    expect(answer.status).toBe(200);
    const changes = await changesOf(String(answer.body.id));
    expect(changes.filter((c) => c.ref === "rule:d")).toHaveLength(1);
  });

  it("lets a bot delete an entry it covers, and refuses one it doesn't like a missing one", async () => {
    await seed();
    await draft({ kind: "rule", value: rule("w1", "w1", WWW_DE, "x") });
    await publishAll();
    const ci = await createAccount("CI", wwwGrant);
    expect((await submit(ci.key, [{ ref: "rule:w1", after: null }])).status).toBe(200);
    const denied = await submit(ci.key, [{ ref: "term:blog-cart", after: null }]);
    const missing = await submit(ci.key, [{ ref: "term:nope", after: null }]);
    expect(denied).toEqual({ status: 403, body: { error: "This service account can't draft term:blog-cart", code: "DRAFT_NOT_ALLOWED" } });
    expect(missing.status).toBe(403);
  });

  it("leaves an account unchanged when an update is refused", async () => {
    await seed();
    const ci = await createAccount("CI", wwwGrant);
    const before = (await stateOf()).serviceAccounts;
    const bad = [
      { name: "CI2", grants: [grant("www", "*", "de-DE", ["glossary:read"])], disabled: true },
      { name: "CI2", grants: [grant("www", "*", "*", ["publish"])], disabled: true },
      { name: " ", grants: wwwGrant, disabled: true },
      { name: "CI2", grants: wwwGrant },
      { name: "CI2", grants: wwwGrant, disabled: "no" },
    ];
    for (const body of bad) expect((await update(ci.id, body)).status, JSON.stringify(body)).toBe(400);
    expect((await stateOf()).serviceAccounts).toEqual(before);
    expect((await botRule(ci.key, "ok")).status).toBe(200);
  });

  it("adds a key to a disabled account without enabling it", async () => {
    await seed();
    const ci = await createAccount("CI", readGrant("blog"));
    await update(ci.id, { name: "CI", grants: readGrant("blog"), disabled: true });
    const fresh = String((await call("POST", `/api/service-accounts/${ci.id}/keys`, { name: "Second" })).body.secret);
    await call("POST", `/api/service-accounts/${ci.id}/credentials/${ci.keyId}/revoke`, {});
    expect((await fetchBundle("/api/v1/glossaries/blog/default", fresh)).status).toBe(401);
    expect((await fetchBundle("/api/v1/glossaries/blog/default", ci.key)).status).toBe(401);
    await update(ci.id, { name: "CI", grants: readGrant("blog"), disabled: false });
    expect((await fetchBundle("/api/v1/glossaries/blog/default", fresh)).status).toBe(200);
    expect((await fetchBundle("/api/v1/glossaries/blog/default", ci.key)).status).toBe(401);
  });

  it("shows a renamed account under its new name in earlier requests", async () => {
    await seed();
    const ci = await createAccount("Old name", wwwGrant);
    const id = String((await botRule(ci.key, "r")).body.id);
    await update(ci.id, { name: "New name", grants: wwwGrant, disabled: false });
    const approved = (await call("POST", `/api/requests/${id}/approve`, {})).body as unknown as EverythingAnswer;
    expect(approved.events[0]?.detail).toContain("Requested by New name (service account)");
  });

  it("refuses everything for an account whose grants were cleared, but keeps its token valid", async () => {
    await seed();
    const ci = await createAccount("CI", [grant("www", "*", "*", ["glossary:read", "glossary:draft"])]);
    await update(ci.id, { name: "CI", grants: [], disabled: false });
    expect((await fetchBundle("/api/v1/glossaries/www/default", ci.key)).status).toBe(404);
    expect((await botRule(ci.key, "r")).status).toBe(403);
    expect((await asBot(ci.key, "POST", "/api/v1/requests/00000000-0000-0000-0000-000000000000/withdraw", {})).status).toBe(404);
  });

  it("tells only accounts that could read a deleted source that it's gone", async () => {
    await seed();
    const mobile = await createAccount("Mobile", [grant("blog", "mobile", "*", ["glossary:read"])]);
    const helpCenter = await createAccount("Help center", readGrant("blog"));
    const drafter = await createAccount("Drafter", [grant("blog", "*", "*", ["glossary:draft"])]);
    await draft({ kind: "project", value: project("blog", ["de-DE", "ja-JP"], { sources: SOURCES.slice(0, 1) }) });
    await publishAll();

    for (const path of ["mobile", "mobile/releases/1", "mobile/releases/9"]) {
      expect(await fetchBundle(`/api/v1/glossaries/blog/${path}`, mobile.key)).toEqual({
        status: 410,
        body: { error: "blog/mobile was deleted" },
      });
    }
    // Everyone else gets what a source that never existed gets, and the grant reads nothing else.
    const refused = (source: string) => ({ status: 404, body: { error: `No glossary blog/${source} for this service account` } });
    for (const token of [helpCenter.key, drafter.key]) {
      expect(await fetchBundle("/api/v1/glossaries/blog/mobile", token)).toEqual(refused("mobile"));
      expect(await fetchBundle("/api/v1/glossaries/blog/never", token)).toEqual(refused("never"));
    }
    expect(await fetchBundle("/api/v1/glossaries/blog/default", mobile.key)).toEqual(refused("default"));
    expect((await fetchBundle("/api/v1/glossaries/blog/default", helpCenter.key)).status).toBe(200);
  });

  it("gives a linked machine identity the same answers as its account's key on each source's bundle", async () => {
    await seed();
    const mobile = await createAccount("Mobile", [grant("blog", "mobile", "*", ["glossary:read"])]);
    const machine: MachineIdentity = { machine: "e367826f93b8d71185e03fe518aff3b4.access" };
    expect((await call("POST", `/api/service-accounts/${mobile.id}/identities`, { name: "Deploy", subject: machine.machine })).status).toBe(
      200,
    );
    const both = async (path: string) => {
      const byKey = await fetchBundle(path, mobile.key);
      user = machine;
      try {
        expect(await call("GET", path), path).toEqual(byKey);
      } finally {
        user = ADMIN;
      }
      return byKey;
    };
    expect((await both("/api/v1/glossaries/blog/mobile")).body).toMatchObject({ project: "blog", source: "mobile", release: 1 });
    expect((await both("/api/v1/glossaries/blog/mobile/releases/1")).status).toBe(200);
    expect((await both("/api/v1/glossaries/blog/default")).status).toBe(404);
    await draft({ kind: "project", value: project("blog", ["de-DE", "ja-JP"], { sources: SOURCES.slice(0, 1) }) });
    await publishAll();
    expect(await both("/api/v1/glossaries/blog/mobile")).toEqual({ status: 410, body: { error: "blog/mobile was deleted" } });
  });

  it("covers nothing in a deleted project, whose entries went with it", async () => {
    await seed();
    const ci = await createAccount("CI", [grant("blog", "*", "*", ["glossary:read", "glossary:draft"])]);
    expect((await fetchBundle("/api/v1/glossaries/blog/default", ci.key)).status).toBe(200);
    await remove("project:blog");
    await publishAll();
    expect((await stateOf()).workspace.terms).toEqual([]);

    expect(await fetchBundle("/api/v1/glossaries/blog/default", ci.key)).toEqual({
      status: 410,
      body: { error: "blog/default was deleted" },
    });
    expect(await submit(ci.key, [{ ref: "term:blog-cart", after: null }])).toEqual({
      status: 403,
      body: { error: "This service account can't draft term:blog-cart", code: "DRAFT_NOT_ALLOWED" },
    });
    expect((await stateOf()).requests).toEqual([]);
  });

  it("treats a deleted project like people do under an all-projects grant", async () => {
    await seed();
    const everywhere = await createAccount("Everywhere", [grant("*", "*", "*", ["glossary:read", "glossary:draft"])]);
    const blogOnly = await createAccount("Blog only", [grant("blog", "*", "*", ["glossary:draft"])]);
    await remove("project:blog");
    await publishAll();
    expect((await fetchBundle("/api/v1/glossaries/blog/default", everywhere.key)).status).toBe(410);
    expect((await fetchBundle("/api/v1/glossaries/blog/never", everywhere.key)).status).toBe(404);

    // Its id can't come back, and an account whose grant named it learns nothing more.
    const revived = add({ kind: "project", value: project("blog", ["de-DE"]) });
    const asEverywhere = await submit(everywhere.key, [revived]);
    expect(asEverywhere.status).toBe(400);
    expect(asEverywhere.body.error).toMatch(/was deleted and can't be used again/);
    expect(await submit(blogOnly.key, [revived])).toEqual({
      status: 403,
      body: { error: "This service account can't draft project:blog", code: "DRAFT_NOT_ALLOWED" },
    });

    // Its entries went with it, so there's nothing left to delete or edit.
    expect((await submit(everywhere.key, [{ ref: "term:blog-cart", after: null }])).status).toBe(403);
    expect((await submit(everywhere.key, [add({ kind: "term", value: term("blog-cart", BLOG_DE, "cart", "Korb") })])).status).toBe(400);
  });

  it("reaches entries an earlier project deletion left behind only through all-projects grants", async () => {
    await seed();
    const everywhere = await createAccount("Everywhere", [grant("*", "*", "*", ["glossary:draft"])]);
    const blogOnly = await createAccount("Blog only", [grant("blog", "*", "*", ["glossary:draft"])]);
    await call("POST", "/api/people", { email: EDITOR.email, name: "Roberta", grants: [{ project: "blog", source: "*", locale: "*" }] });
    await remove("project:blog");
    await publishAll();
    // Deletions published before entries went with their project left them in place.
    const leftover = { kind: "term", value: term("left", BLOG_DE, "basket", "Korb") };
    await db.batch([
      { sql: "INSERT INTO entities (ref, position, entity) VALUES ('term:left', 99, ?)", params: [JSON.stringify(leftover)] },
    ]);
    const deletion = { ref: "term:left", after: null };

    user = EDITOR;
    await remove("term:left");
    const refused = await publishAll();
    expect(refused.status).toBe(403);
    expect(refused.body.error).toMatch(/blog:all:de-DE/);
    user = ADMIN;
    await call("POST", "/api/drafts/discard", { refs: ["term:left"] });
    expect(await submit(blogOnly.key, [deletion])).toEqual({
      status: 403,
      body: { error: "This service account can't draft term:left", code: "DRAFT_NOT_ALLOWED" },
    });
    const accepted = await submit(everywhere.key, [deletion]);
    expect(accepted.status).toBe(200);
    expect((await changesOf(String(accepted.body.id))).map((c) => c.ref)).toEqual(["term:left"]);
  });

  it("refuses a second marker for one entry in one layer, in a request, against what's published and when approving", async () => {
    await seed();
    const ci = await createAccount("CI", [grant("blog", "*", "*", ["glossary:draft"])]);
    const toggle = (id: string, state: "on" | "off") => add({ kind: "marker", value: marker(id, BLOG, "rules", "voice", state) });

    const both = await submit(ci.key, [toggle("m1", "off"), toggle("m2", "on")]);
    expect(both.status).toBe(400);
    expect(both.body.error).toMatch(/already turns that entry on or off/);

    // Two requests can each add one, so publishing is where the second is refused.
    const first = String((await submit(ci.key, [toggle("m1", "off")])).body.id);
    const second = String((await submit(ci.key, [toggle("m2", "on")])).body.id);
    expect((await call("POST", `/api/requests/${first}/approve`, {})).status).toBe(200);
    const clash = await call("POST", `/api/requests/${second}/approve`, {});
    expect(clash.status).toBe(409);
    expect(clash.body.error).toMatch(/already turns that entry on or off/);
    expect((await stateOf()).workspace.markers.map((m) => m.id)).toEqual(["m1"]);
    expect((await submit(ci.key, [toggle("m3", "on")])).status).toBe(400);
  });

  it("keeps a bot request out of the people's withdraw", async () => {
    await seed();
    const ci = await createAccount("CI", wwwGrant);
    const id = String((await botRule(ci.key, "r")).body.id);
    expect((await call("POST", `/api/requests/${id}/withdraw`, {})).status).toBe(403);
    const state = await stateOf();
    expect(state.requests[0]?.status).toBe("pending");
    expect(state.drafts).toEqual([]);
  });

  it("reads the Bearer scheme case-insensitively but nothing else", async () => {
    await seed();
    const ci = await createAccount("CI", readGrant("blog"));
    for (const scheme of ["bearer", "BEARER", "Bearer"]) {
      expect(
        (await call("GET", "/api/v1/glossaries/blog/default", undefined, { authorization: `${scheme} ${ci.key}` })).status,
        scheme,
      ).toBe(200);
    }
    for (const value of ["Bearer", "Bearer ", `Bearer ${ci.key}x`, `Token ${ci.key}`, ci.key]) {
      expect((await call("GET", "/api/v1/glossaries/blog/default", undefined, { authorization: value })).status, value).toBe(401);
    }
  });

  it("covers a project-settings change only under a project-wide grant", async () => {
    await seed();
    const settings = project("blog", ["de-DE", "ja-JP"], { name: "Renamed", sources: SOURCES });
    const narrow = await createAccount("Narrow", [grant("blog", "*", "de-DE", ["glossary:draft"])]);
    expect((await submit(narrow.key, [add({ kind: "project", value: settings })])).status).toBe(403);
    const other = await createAccount("Other", wwwGrant);
    expect((await submit(other.key, [add({ kind: "project", value: settings })])).status).toBe(403);
    const wide = await createAccount("Wide", [grant("blog", "*", "*", ["glossary:draft"])]);
    expect((await submit(wide.key, [add({ kind: "project", value: settings })])).status).toBe(200);
  });

  it("answers a missing source like an uncovered one under a source grant", async () => {
    await seed();
    const ci = await createAccount("CI", [grant("blog", "mobile", "*", ["glossary:draft"])]);
    const missingSource = await submit(ci.key, [add({ kind: "term", value: term("x", at("blog", "de-DE", "nope"), "a", "b") })]);
    const otherSource = await submit(ci.key, [add({ kind: "term", value: term("x", at("blog", "de-DE"), "a", "b") })]);
    expect(missingSource).toEqual({ status: 403, body: { error: "This service account can't draft term:x", code: "DRAFT_NOT_ALLOWED" } });
    expect(otherSource).toEqual(missingSource);
  });

  it("refuses an id taken in a layer outside the grants without saying it exists", async () => {
    await seed();
    const ci = await createAccount("CI", wwwGrant);
    const taken = await submit(ci.key, [add({ kind: "term", value: term("blog-cart", WWW_DE, "cart", "Korb") })]);
    expect(taken).toEqual({ status: 403, body: { error: "This service account can't draft term:blog-cart", code: "DRAFT_NOT_ALLOWED" } });
  });

  it("caps an account's pending and recent requests, while settling, people and other accounts still work", async () => {
    await seed();
    const ci = await createAccount("CI", wwwGrant);
    const ids: string[] = [];
    for (let i = 0; i < 20; i++) ids.push(String((await botRule(ci.key, `r${i}`)).body.id));
    const over = await botRule(ci.key, "r20");
    expect(over.status).toBe(429);
    expect(over.body.error).toMatch(/20 requests that are pending or less than an hour old/);
    const state = await stateOf();
    expect(state.requests).toHaveLength(20);
    expect(state.events.filter((e) => e.type === "request")).toHaveLength(20);

    // Settling works at the cap, but a settled request keeps counting while it's recent.
    expect((await call("POST", `/api/requests/${ids[0]}/approve`, {})).status).toBe(200);
    // Withdrawing needs no body.
    expect((await asBot(ci.key, "POST", `/api/v1/requests/${ids[1]}/withdraw`)).status).toBe(200);
    expect((await botRule(ci.key, "r20")).status).toBe(429);

    // Past the hour, the two settled requests stop counting and the 18 pending ones still do.
    const earlier = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    await db.batch([{ sql: "UPDATE requests SET at = ? WHERE by = ?", params: [earlier, `service-account:${ci.id}`] }]);
    expect((await botRule(ci.key, "r20")).status).toBe(200);
    expect((await botRule(ci.key, "r21")).status).toBe(200);
    expect((await botRule(ci.key, "r22")).status).toBe(429);

    const other = await createAccount("Other", wwwGrant);
    expect((await botRule(other.key, "o")).status).toBe(200);
    user = EDITOR;
    for (let i = 0; i < 21; i++) {
      await draft({ kind: "rule", value: rule(`p${i}`, `p${i}`, WWW_DE, "x") });
      expect((await call("POST", "/api/requests", { refs: [`rule:p${i}`] })).status, `person request ${i}`).toBe(200);
    }
  });

  it("records a repeated fetch of the same release once", async () => {
    await seed();
    const ci = await createAccount("CI", readGrant("blog"));
    await fetchBundle("/api/v1/glossaries/blog/default/releases/1", ci.key);
    expect((await fetchBundle("/api/v1/glossaries/blog/default/releases/9", ci.key)).status).toBe(404);
    await fetchBundle("/api/v1/glossaries/blog/default/releases/1", ci.key);
    expect((await stateOf()).events.filter((e) => e.type === "delivery")).toHaveLength(1);
  });

  it("refuses a person whose identity looks like a service account", async () => {
    user = { email: "Service-Account:abc", name: "Impostor" };
    expect((await call("GET", "/api/everything")).status).toBe(401);
  });
});

describe("one bundle per content source", () => {
  const DEFAULT = { id: "default", name: "Help center" };
  const MOBILE = { id: "mobile", name: "Mobile app" };
  const stateOf = async () => (await call("GET", "/api/everything")).body as unknown as EverythingAnswer;
  const twoSources = (id: string): Entity => ({ kind: "project", value: project(id, ["de-DE"], { sources: [DEFAULT, MOBILE] }) });
  const addTerm = (projectId: string, source: string, id: string, from: string, to: string) =>
    draft({ kind: "term", value: term(id, at(projectId, "de-DE", source), from, to) });
  const releasesOf = async (projectId: string, source: string) =>
    ((await stateOf()).releases as { project: string; source: string; number: number }[])
      .filter((r) => r.project === projectId && r.source === source)
      .map((r) => r.number);
  const terms = (response: { body: Record<string, unknown> }) =>
    Object.keys((response.body.locales as Record<string, { preferredTranslations: object }>)["de-DE"]?.preferredTranslations ?? {});

  /** Every source of one project, as a project's builds read them. */
  const readsProject = (projectId: string) => [{ project: projectId, source: "*", locale: "*", permissions: ["glossary:read"] }];

  /** Publishes projects with a default and a mobile source and returns a read token for each project's sources. */
  async function setup(...ids: string[]): Promise<Record<string, string>> {
    for (const id of ids) await draft(twoSources(id));
    await publishAll();
    const tokens: Record<string, string> = {};
    for (const id of ids) tokens[id] = (await createAccount(`${id} builds`, readsProject(id))).key;
    return tokens;
  }

  it("answers a project and a source, and nothing for one of them alone", async () => {
    const { blog } = await setup("blog");
    const token = String(blog);
    for (const source of ["default", "mobile"]) {
      expect((await fetchBundle(`/api/v1/glossaries/blog/${source}`, token)).body).toMatchObject({ project: "blog", source, release: 1 });
      expect((await fetchBundle(`/api/v1/glossaries/blog/${source}/releases/1`, token)).body).toMatchObject({
        project: "blog",
        source,
        release: 1,
      });
    }
    for (const path of [
      "/api/v1/glossaries/blog",
      "/api/v1/glossaries/blog/releases/1",
      "/api/v1/glossaries/blog/default/extra",
      "/api/v1/glossaries/blog/",
      "/api/v1/glossaries//default",
      "/api/v1/glossaries/blog/de.fault",
      "/api/v1/glossaries/blog/default/releases/x",
      `/api/v1/glossaries/blog/${"a".repeat(101)}`,
    ]) {
      expect((await fetchBundle(path, token)).status).toBe(404);
    }
    expect((await fetchBundle("/api/v1/glossaries/blog/ghost", token)).status).toBe(404);
    expect((await fetchBundle("/api/v1/glossaries/blog/mobile")).status).toBe(401);
  });

  it("cuts a release only for the source whose output changes, and a pin on one is unaffected by the other", async () => {
    const { blog } = await setup("blog");
    const token = String(blog);
    await call("POST", "/api/projects/blog/pin", { source: "default", release: 1 });

    await addTerm("blog", "mobile", "m1", "basket", "Korb");
    await publishAll("mobile");
    expect([await releasesOf("blog", "default"), await releasesOf("blog", "mobile")]).toEqual([[1], [1, 2]]);
    expect((await fetchBundle("/api/v1/glossaries/blog/mobile", token)).body).toMatchObject({ source: "mobile", release: 2 });
    expect((await fetchBundle("/api/v1/glossaries/blog/default", token)).body).toMatchObject({ source: "default", release: 1 });

    await addTerm("blog", "default", "d1", "cart", "Warenkorb");
    await publishAll("help center");
    expect([await releasesOf("blog", "default"), await releasesOf("blog", "mobile")]).toEqual([
      [1, 2],
      [1, 2],
    ]);
    // The help center stays on its pin; its newer release and the mobile bundle are separate reads.
    const pinned = await fetchBundle("/api/v1/glossaries/blog/default", token);
    expect(pinned.body.release).toBe(1);
    expect(terms(pinned)).toEqual([]);
    expect(terms(await fetchBundle("/api/v1/glossaries/blog/default/releases/2", token))).toEqual(["cart"]);
    expect(terms(await fetchBundle("/api/v1/glossaries/blog/mobile", token))).toEqual(["basket"]);
    expect(terms(await fetchBundle("/api/v1/glossaries/blog/mobile/releases/1", token))).toEqual([]);
    expect((await stateOf()).sourceDelivery).toMatchObject([
      { source: "default", pin: 1, fetchedRelease: 2 },
      { source: "mobile", pin: null, fetchedRelease: 1 },
    ]);
  });

  it("keeps projects with identically named sources and release numbers apart", async () => {
    const tokens = await setup("blog", "www");
    await addTerm("blog", "mobile", "b1", "basket", "Korb");
    await addTerm("www", "mobile", "w1", "cart", "Wagen");
    await publishAll();
    expect(await releasesOf("blog", "mobile")).toEqual([1, 2]);
    expect(await releasesOf("www", "mobile")).toEqual([1, 2]);
    for (const [project, term] of [
      ["blog", "basket"],
      ["www", "cart"],
    ] as const) {
      for (const path of [`/api/v1/glossaries/${project}/mobile`, `/api/v1/glossaries/${project}/mobile/releases/2`]) {
        const response = await fetchBundle(path, String(tokens[project]));
        expect(response.body).toMatchObject({ project, source: "mobile", release: 2 });
        expect(terms(response)).toEqual([term]);
      }
    }
    expect((await fetchBundle("/api/v1/glossaries/www/mobile", String(tokens.blog))).status).toBe(404);
    expect((await fetchBundle("/api/v1/glossaries/blog/mobile/releases/1", String(tokens.www))).status).toBe(404);
  });

  it("stores each source's snapshot under its own key", async () => {
    const snapshots = memorySnapshots();
    app = readingEverything(previewing(createConstellation))({ db, snapshots, identity: async () => user, admins: [ADMIN.email] });
    await setup("blog", "www");
    expect([...snapshots.entries.keys()].map((k) => k.replace(/-[\w-]{36}/, "")).sort()).toEqual(
      ["blog/default", "blog/mobile", "www/default", "www/mobile"].flatMap((s) => [`bundles/${s}/1.default.json`, `bundles/${s}/1.json`]),
    );
  });

  it("gives sources whose ids differ only in case snapshot keys that differ even in lower case", async () => {
    const snapshots = memorySnapshots();
    app = readingEverything(previewing(createConstellation))({ db, snapshots, identity: async () => user, admins: [ADMIN.email] });
    const sources = [DEFAULT, { id: "Mobile", name: "Mobile" }, { id: "mobile", name: "mobile" }];
    await draft({ kind: "project", value: project("blog", ["de-DE"], { sources }) });
    expect((await publishAll()).status).toBe(200);
    const keys = [...snapshots.entries.keys()];
    // Each release has its bundle and its default locales.
    expect(keys).toHaveLength(6);
    expect(new Set(keys.map((k) => k.toLowerCase())).size).toBe(6);
    const { key: token } = await createAccount("blog builds", readsProject("blog"));
    expect((await fetchBundle("/api/v1/glossaries/blog/Mobile", token)).body).toMatchObject({ source: "Mobile" });
    expect((await fetchBundle("/api/v1/glossaries/blog/mobile", token)).body).toMatchObject({ source: "mobile" });
  });

  it("answers 410 Gone for a deleted source's latest, numbered and pinned URLs, and keeps its history", async () => {
    const { blog } = await setup("blog");
    const token = String(blog);
    await addTerm("blog", "mobile", "m1", "basket", "Korb");
    await publishAll();
    await call("POST", "/api/projects/blog/pin", { source: "mobile", release: 1 });
    await fetchBundle("/api/v1/glossaries/blog/mobile", token);

    await draft({ kind: "project", value: project("blog", ["de-DE"], { sources: [DEFAULT] }) });
    expect((await publishAll()).status).toBe(200);

    for (const path of ["mobile", "mobile/releases/1", "mobile/releases/2", "mobile/releases/9"]) {
      const response = await fetchBundle(`/api/v1/glossaries/blog/${path}`, token);
      expect(response.status).toBe(410);
      expect(response.body.error).toMatch(/deleted/);
    }
    // Only accounts that could read it learn that a source was deleted.
    expect((await fetchBundle("/api/v1/glossaries/blog/mobile")).status).toBe(401);
    const other = await createAccount("www builds", readsProject("www"));
    expect((await fetchBundle("/api/v1/glossaries/blog/mobile", other.key)).status).toBe(404);
    expect((await fetchBundle("/api/v1/glossaries/blog/ghost", token)).status).toBe(404);
    expect((await fetchBundle("/api/v1/glossaries/blog/default", token)).status).toBe(200);
    expect(await releasesOf("blog", "mobile")).toEqual([1, 2]);
    const state = await stateOf();
    expect(state.retiredSources).toEqual([{ project: "blog", source: "mobile" }]);
    expect(state.sourceDelivery.map((d) => d.source)).toEqual(["default"]);
    expect((await draft(twoSources("blog"))).status).toBe(400);
  });

  it("won't bring a deleted project back, so none of its sources can serve again", async () => {
    const { blog } = await setup("blog");
    expect((await remove("project:blog")).status).toBe(200);
    expect((await publishAll()).status).toBe(200);
    const again = await draft({ kind: "project", value: project("blog", ["de-DE"]) });
    expect(again.status).toBe(400);
    expect(again.body.error).toContain("can't be used again");
    expect((await fetchBundle("/api/v1/glossaries/blog/mobile", String(blog))).status).toBe(410);
    expect((await stateOf()).sourceDelivery).toEqual([]);
  });

  it("pins per source, only to that source's own releases", async () => {
    await setup("blog");
    await addTerm("blog", "mobile", "m1", "basket", "Korb");
    await addTerm("blog", "mobile", "m2", "cart", "Wagen");
    await publishAll();
    await addTerm("blog", "mobile", "m3", "bag", "Tasche");
    await publishAll();
    expect([await releasesOf("blog", "default"), await releasesOf("blog", "mobile")]).toEqual([[1], [1, 2, 3]]);
    const pin = (body: Record<string, unknown>) => call("POST", "/api/projects/blog/pin", body);
    expect((await pin({ source: "default", release: 3 })).status).toBe(400);
    expect((await pin({ source: "mobile", release: 3 })).status).toBe(200);
    expect((await pin({ source: "ghost", release: 1 })).status).toBe(404);
    expect((await pin({ release: 1 })).status).toBe(400);
    expect((await pin({ source: "a/b", release: 1 })).status).toBe(400);
    expect((await stateOf()).sourceDelivery).toMatchObject([{ source: "mobile", pin: 3 }]);
    expect((await pin({ source: "mobile", release: null })).status).toBe(200);
    expect((await stateOf()).sourceDelivery).toMatchObject([{ source: "mobile", pin: null }]);
  });

  it("moves only the pins asked for, only on sources that got a release", async () => {
    await setup("blog");
    await call("POST", "/api/projects/blog/pin", { source: "default", release: 1 });
    await call("POST", "/api/projects/blog/pin", { source: "mobile", release: 1 });
    await addTerm("blog", "mobile", "m1", "basket", "Korb");
    const refs = ((await stateOf()).drafts as { ref: string }[]).map((d) => d.ref);
    const movePins = [
      { project: "blog", source: "default" },
      { project: "blog", source: "mobile" },
    ];
    expect((await call("POST", "/api/publish", { refs, movePins: [{ project: "blog" }] })).status).toBe(400);
    expect((await call("POST", "/api/publish", { refs, movePins })).status).toBe(200);
    expect((await stateOf()).sourceDelivery).toMatchObject([
      { source: "default", pin: 1 },
      { source: "mobile", pin: 2 },
    ]);
  });

  it("writes an activity event only for a release higher than any fetched before, while the last fetch keeps moving", async () => {
    const { blog } = await setup("blog");
    const token = String(blog);
    await addTerm("blog", "mobile", "m1", "basket", "Korb");
    await publishAll();
    await addTerm("blog", "mobile", "m2", "cart", "Wagen");
    await publishAll();
    // A pin row created before any fetch has no highest release yet.
    await call("POST", "/api/projects/blog/pin", { source: "mobile", release: 3 });
    const fetched = async () =>
      (await stateOf()).events
        .filter((e) => e.title.startsWith("blog builds (service account) fetched blog · Mobile app"))
        .map((e) => e.title);
    const last = async () => (await stateOf()).sourceDelivery.find((d) => d.source === "mobile");

    // One caller stays on the pin, another asks for an older release: switching never repeats an event.
    for (const path of ["mobile", "mobile/releases/1", "mobile", "mobile/releases/1", "mobile/releases/2", "mobile"]) {
      expect((await fetchBundle(`/api/v1/glossaries/blog/${path}`, token)).status).toBe(200);
    }
    expect(await fetched()).toEqual(["blog builds (service account) fetched blog · Mobile app release 3"]);
    expect(await last()).toMatchObject({ pin: 3, fetchedRelease: 3, fetchedAt: expect.any(String) });
    await fetchBundle("/api/v1/glossaries/blog/mobile/releases/1", token);
    expect(await last()).toMatchObject({ fetchedRelease: 1 });
    expect(await fetched()).toHaveLength(1);

    // A newer release is news again, once.
    await addTerm("blog", "mobile", "m3", "bag", "Tasche");
    await publishAll();
    await call("POST", "/api/projects/blog/pin", { source: "mobile", release: null });
    await fetchBundle("/api/v1/glossaries/blog/mobile", token);
    await fetchBundle("/api/v1/glossaries/blog/mobile/releases/3", token);
    await fetchBundle("/api/v1/glossaries/blog/mobile", token);
    expect(await fetched()).toEqual([
      "blog builds (service account) fetched blog · Mobile app release 4",
      "blog builds (service account) fetched blog · Mobile app release 3",
    ]);
    expect(await last()).toMatchObject({ fetchedRelease: 4 });
  });

  it("records the last fetch and the activity per source", async () => {
    const { blog } = await setup("blog");
    await fetchBundle("/api/v1/glossaries/blog/mobile", String(blog));
    await fetchBundle("/api/v1/glossaries/blog/mobile", String(blog));
    const state = await stateOf();
    expect(state.sourceDelivery).toMatchObject([{ project: "blog", source: "mobile", fetchedRelease: 1, pin: null }]);
    expect(state.events.filter((e) => e.title === "blog builds (service account) fetched blog · Mobile app release 1")).toHaveLength(1);
  });

  it("answers 404 for release 0 and huge numbers and 405 for other methods, and reads leading zeros as the same release", async () => {
    const { blog } = await setup("blog");
    const token = String(blog);
    expect((await fetchBundle("/api/v1/glossaries/blog/default/releases/0", token)).status).toBe(404);
    expect((await fetchBundle(`/api/v1/glossaries/blog/default/releases/${"9".repeat(400)}`, token)).status).toBe(404);
    expect((await fetchBundle("/api/v1/glossaries/blog/default/releases/01", token)).body).toMatchObject({ release: 1 });
    for (const method of ["POST", "PUT", "DELETE"]) {
      const response = await call(method, "/api/v1/glossaries/blog/default", undefined, { authorization: `Bearer ${token}` });
      expect(response.status).toBe(405);
    }
  });

  it("refuses to pin a deleted source, and a pin on a deleted source is gone with it", async () => {
    const { blog } = await setup("blog");
    await call("POST", "/api/projects/blog/pin", { source: "mobile", release: 1 });
    await draft({ kind: "project", value: project("blog", ["de-DE"], { sources: [DEFAULT] }) });
    await publishAll();
    expect((await call("POST", "/api/projects/blog/pin", { source: "mobile", release: 1 })).status).toBe(404);
    expect((await stateOf()).sourceDelivery).toEqual([]);
    expect((await fetchBundle("/api/v1/glossaries/blog/mobile/releases/1", String(blog))).status).toBe(410);
  });

  it("ignores a movePin for a source that got no release, and keeps its pin", async () => {
    await setup("blog");
    await call("POST", "/api/projects/blog/pin", { source: "default", release: 1 });
    await call("POST", "/api/projects/blog/pin", { source: "mobile", release: 1 });
    await addTerm("blog", "mobile", "m1", "basket", "Korb");
    const refs = ((await stateOf()).drafts as { ref: string }[]).map((d) => d.ref);
    const movePins = [{ project: "blog", source: "default" }];
    expect((await call("POST", "/api/publish", { refs, movePins })).status).toBe(200);
    expect((await stateOf()).sourceDelivery).toMatchObject([
      { source: "default", pin: 1 },
      { source: "mobile", pin: 1 },
    ]);
  });

  it("never moves an unpinned source's pin", async () => {
    await setup("blog");
    await addTerm("blog", "mobile", "m1", "basket", "Korb");
    const refs = ((await stateOf()).drafts as { ref: string }[]).map((d) => d.ref);
    await call("POST", "/api/publish", { refs, movePins: [{ project: "blog", source: "mobile" }] });
    expect((await stateOf()).sourceDelivery).toEqual([]);
  });

  it("refuses movePins for a project the publisher's grants don't cover, before publishing anything", async () => {
    await setup("blog", "www");
    await call("POST", "/api/people", { email: EDITOR.email, name: EDITOR.name, grants: [{ project: "blog", locale: "de-DE" }] });
    await addTerm("blog", "mobile", "m1", "basket", "Korb");
    const refs = ((await stateOf()).drafts as { ref: string }[]).map((d) => d.ref);
    user = EDITOR;
    const denied = await call("POST", "/api/publish", { refs, movePins: [{ project: "www", source: "mobile" }] });
    expect(denied.status).toBe(403);
    expect(denied.body.error).toMatch(/www\/mobile/);
    expect(await releasesOf("blog", "mobile")).toEqual([1]);
  });

  it("lets a second publish of the same drafts fail without a duplicate release", async () => {
    await setup("blog");
    await addTerm("blog", "mobile", "m1", "basket", "Korb");
    const { drafts } = await stateOf();
    const [a, b] = await Promise.all([call("POST", "/api/publish", { drafts }), call("POST", "/api/publish", { drafts })]);
    expect([a.status, b.status].filter((s) => s === 200)).toHaveLength(1);
    expect(await releasesOf("blog", "mobile")).toEqual([1, 2]);
  });

  it("answers a deleted project's source URLs with 410 to accounts that could read them, and drops its fetch records", async () => {
    const { blog } = await setup("blog");
    await fetchBundle("/api/v1/glossaries/blog/mobile", String(blog));
    await remove("project:blog");
    await publishAll();
    for (const path of ["default", "mobile", "mobile/releases/1"]) {
      expect((await fetchBundle(`/api/v1/glossaries/blog/${path}`, String(blog))).status).toBe(410);
    }
    expect((await fetchBundle("/api/v1/glossaries/blog/ghost", String(blog))).status).toBe(404);
    const state = await stateOf();
    expect(state.sourceDelivery).toEqual([]);
    expect(state).not.toHaveProperty("delivery");
  });

  it("records neither a fetch nor its activity when the source is deleted while the bundle is read", async () => {
    // A deleting publish lands after the fetch read the releases and before it writes.
    let deleting = false;
    const racing: SqlDatabase = {
      all: async (sql, params) => {
        const rows = await db.all(sql, params);
        if (deleting && sql.includes("FROM releases WHERE"))
          await db.batch([{ sql: "INSERT OR IGNORE INTO retired_sources (project, source) VALUES ('blog', 'mobile')" }]);
        return rows;
      },
      batch: (statements) => db.batch(statements),
    };
    app = readingEverything(previewing(createConstellation))({
      db: racing,
      identity: async () => user,
      admins: [ADMIN.email],
      snapshots: memorySnapshots(),
    });
    const { blog } = await setup("blog");
    const events = (await stateOf()).events.length;
    deleting = true;
    expect((await fetchBundle("/api/v1/glossaries/blog/mobile", String(blog))).status).toBe(200);
    const state = await stateOf();
    expect(state.sourceDelivery).toEqual([]);
    expect(state.events).toHaveLength(events);
  });

  it("has no project token route left", async () => {
    await setup("blog");
    const before = await stateOf();
    expect((await call("POST", "/api/projects/blog/token", {})).status).toBe(404);
    expect(await stateOf()).toEqual(before);
  });
});

describe("inflection rules", () => {
  const saveRules = (value: object) => draft({ kind: "inflection", value } as Entity);
  const refused = async (value: object, message: RegExp) => {
    const { status, body } = await saveRules(value);
    expect(status).toBe(400);
    expect(body.error).toMatch(message);
  };

  it("drafts and publishes one language's rules in the shared layer, keyed by language", async () => {
    await seedBlog();
    const pt = inflection("pt", {
      suffixes: [
        ["", "s"],
        ["ão", "ões"],
      ],
      words: [["ir", "vá"]],
    });
    expect((await saveRules(pt)).status).toBe(200);
    expect((await publishAll()).status).toBe(200);
    const { body } = await call("GET", "/api/everything");
    expect((body.workspace as { inflections: unknown[] }).inflections).toEqual([pt]);
    expect((await remove("inflection:pt")).status).toBe(200);
    expect((await publishAll()).status).toBe(200);
    expect(((await call("GET", "/api/everything")).body.workspace as { inflections: unknown[] }).inflections).toEqual([]);
  });

  it("checks rules with PolyStella's own validator", async () => {
    await refused(inflection("en", { suffixes: [["Y", "ies"]] }), /Inflection rules: en\.suffixes\[0\] must be \[ending, replacement\]/);
    await refused(inflection("en", { words: [["child"]] }), /en\.words\[0\] must list at least two/);
    await refused(inflection("en", { words: [["New York", "New Yorks"]] }), /single words/);
    await refused(inflection("en"), /need suffix rules, whole-word rules or both/);
  });

  it("takes a language code, never a locale or a code PolyStella would read as another language", async () => {
    for (const language of ["pt-BR", "PT", "iw", "und", "", "portuguese"]) {
      await refused(inflection(language, { suffixes: [["", "s"]] }), /inflection.language must be/);
    }
  });

  it("keeps rules in the shared layer for all locales", async () => {
    await refused({ ...inflection("pt", { suffixes: [["", "s"]] }), scope: SHARED_DE }, /shared layer for all locales/);
    await refused({ ...inflection("pt", { suffixes: [["", "s"]] }), scope: BLOG }, /shared layer for all locales/);
  });

  it("limits how many rules a language has and how long they are", async () => {
    const pairs = (n: number) =>
      Array.from({ length: n }, (_, i): [string, string] => ["", String.fromCharCode(97 + (i % 26)) + "s".repeat(1 + Math.floor(i / 26))]);
    expect((await saveRules(inflection("es", { suffixes: pairs(60) }))).status).toBe(200);
    await refused(inflection("es", { suffixes: pairs(61) }), /inflection.suffixes must be a list of at most 60 items/);
    await refused(inflection("es", { suffixes: [["", "s".repeat(31)]] }), /at most 30 characters/);
    await refused(inflection("es", { words: [Array.from({ length: 9 }, (_, i) => "a".repeat(i + 1))] }), /at most 8 items/);
    await refused(inflection("es", { words: Array.from({ length: 1001 }, () => ["a", "b"]) }), /at most 1000 items/);
    await refused(
      inflection("es", {
        words: [
          ["casa", "casas"],
          ["casa", "casinha"],
        ],
      }),
      /"casa" is in more than one whole-word rule/,
    );
  });

  it("refuses rules over the size limit", async () => {
    const letters = (i: number) => [...i.toString(26).padStart(4, "0")].map((c) => String.fromCharCode(97 + parseInt(c, 26))).join("");
    const words = Array.from({ length: 1000 }, (_, i) => Array.from({ length: 8 }, (__, j) => `${letters(i * 8 + j)}${"x".repeat(10)}`));
    await refused(inflection("es", { words }), /can't exceed 100000 characters/);
  });

  it("ships rules in the bundles they change, moves only inflected locales, and keeps a pinned release's rules", async () => {
    const token = await seedBlog();
    await draft({ kind: "term", value: term("child", BLOG_DE, "child", "Kind", { inflections: true }) });
    await saveRules(inflection("en", { words: [["child", "children"]] }));
    const first = await publishAll();
    expect(first.body.releases).toMatchObject([{ number: 1 }, { number: 2, locales: ["de-DE"] }]);
    expect((await call("POST", "/api/projects/blog/pin", { source: "default", release: 2 })).status).toBe(200);

    await saveRules(inflection("en", { words: [["child", "children", "childs"]] }));
    // No locale writes Japanese, and blog's only locale is German, so these rules reach no bundle.
    await saveRules(inflection("ja", { suffixes: [["", "たち"]] }));
    const second = await publishAll();
    expect((second.body.releases as unknown[]).slice(2)).toMatchObject([{ number: 3, locales: ["de-DE"] }]);
    await saveRules(inflection("ja", { suffixes: [] }));
    expect(((await publishAll()).body.releases as unknown[]).length).toBe(3);

    const pinned = await fetchBundle("/api/v1/glossaries/blog/default", token);
    expect(pinned.body).toMatchObject({ release: 2, inflectionRules: { en: { words: [["child", "children"]] } } });
    const latest = await fetchBundle("/api/v1/glossaries/blog/default/releases/3", token);
    expect(latest.body).toMatchObject({ locales: { "de-DE": { version: "3" } } });
    expect(latest.body.inflectionRules).toEqual({ en: { words: [["child", "children", "childs"]] } });
  });

  it("needs a grant on the shared layer for all locales to publish or approve rules", async () => {
    await draft({
      kind: "project",
      value: project("blog", ["de-DE"], {
        sources: [
          { id: "default", name: "Help" },
          { id: "mobile", name: "Mobile" },
        ],
      }),
    });
    await publishAll();
    const grants = [
      { project: "blog", source: "*", locale: "*" },
      { project: "blog", source: "mobile", locale: "*" },
      { project: "shared", source: "*", locale: "de-DE" },
      { project: "*", source: "*", locale: "de-DE" },
    ];
    for (const grant of grants) {
      user = ADMIN;
      await call("POST", "/api/people", { email: EDITOR.email, name: "Roberta", grants: [grant] });
      await call("POST", "/api/people", { email: "ada@example.com", name: "Ada", grants: [grant] });
      user = EDITOR;
      expect((await saveRules(inflection("pt", { suffixes: [["", "s"]] }))).status).toBe(200);
      expect((await call("POST", "/api/publish", { refs: ["inflection:pt"] })).status, JSON.stringify(grant)).toBe(403);
      const requested = await call("POST", "/api/requests", { refs: ["inflection:pt"] });
      const request = (requested.body as unknown as EverythingAnswer).requests.find((r) => r.status === "pending");
      user = { email: "ada@example.com", name: "Ada" };
      expect((await call("POST", `/api/requests/${request?.id}/approve`, {})).status, JSON.stringify(grant)).toBe(403);
      user = EDITOR;
      expect((await call("POST", `/api/requests/${request?.id}/withdraw`, {})).status).toBe(200);
      await call("POST", "/api/drafts/discard", { refs: ["inflection:pt"] });
    }
    user = ADMIN;
    await call("POST", "/api/people", { email: EDITOR.email, name: "Roberta", grants: [{ project: "shared", source: "*", locale: "*" }] });
    user = EDITOR;
    await saveRules(inflection("pt", { suffixes: [["", "s"]] }));
    expect((await call("POST", "/api/publish", { refs: ["inflection:pt"] })).status).toBe(200);
  });

  it("keeps releasing a stored project without a source locale, but refuses edits to it until one is set", async () => {
    const token = await seedBlog();
    await db.batch([
      { sql: "UPDATE entities SET entity = json_remove(entity, '$.value.sourceLocale') WHERE ref = ?", params: ["project:blog"] },
    ]);
    const { body: state } = await call("GET", "/api/everything");
    const stored = (state as unknown as EverythingAnswer).workspace.projects.blog;
    expect(stored).not.toHaveProperty("sourceLocale");

    await saveRules(inflection("de", { suffixes: [["", "e"]] }));
    await draft({ kind: "term", value: term("t", BLOG_DE, "child", "Kind", { inflections: true }) });
    expect((await publishAll()).body.releases).toMatchObject([{ number: 1 }, { number: 2, locales: ["de-DE"] }]);
    const bundle = await fetchBundle("/api/v1/glossaries/blog/default", token);
    expect(bundle.body).toMatchObject({ release: 2, inflectionRules: { de: { suffixes: [["", "e"]] } } });

    const edited = await draft({ kind: "project", value: { ...stored, useShared: { rules: false, dnt: true, terms: true } } as Project });
    expect(edited.status).toBe(400);
    expect(edited.body.error).toMatch(/source locale/);
  });

  it("needs a project's source locale when it is saved", async () => {
    const { sourceLocale: _sourceLocale, ...withoutSource } = project("blog", ["de-DE"]);
    const missing = await draft({ kind: "project", value: withoutSource });
    expect(missing.status).toBe(400);
    expect(missing.body.error).toMatch(/source locale/);
    expect((await draft({ kind: "project", value: project("blog", ["de-DE"], { sourceLocale: "english" }) })).status).toBe(400);
    expect((await draft({ kind: "project", value: project("blog", ["de-DE"], { sourceLocale: "en-us" }) })).status).toBe(200);
    const { body } = await call("GET", "/api/everything");
    expect((body.drafts as { after: { value: Project } }[])[0]?.after.value.sourceLocale).toBe("en-US");
  });
});
