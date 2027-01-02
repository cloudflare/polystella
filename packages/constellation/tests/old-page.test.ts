import { describe, expect, it } from "vitest";

import { type Entity, entityRef, entityScope } from "../src/index.js";
import { sqlite } from "../src/node/index.js";
import { createConstellation, memorySnapshots, migrate } from "../src/server/index.js";
import type { DraftsPreview } from "../src/server/preview.js";
import { at, project, term } from "./fixtures.js";

const ADMIN = "inger@example.com";
const RELOAD = { error: "This page is from before an update. Reload it, then try again." };
const TABLES = [
  "entities",
  "drafts",
  "requests",
  "releases",
  "publishes",
  "reviews",
  "events",
  "people",
  "model_settings",
  "model_prices",
  "source_delivery",
  "service_accounts",
  "credentials",
];

/** What these tests look at, of any answer. */
interface Answer {
  error?: string;
  id?: string;
  me?: { email: string };
  drafts?: { ref: string; version: string }[];
  requests?: { id: string; note: string }[];
  publish?: unknown;
}

async function office() {
  const db = sqlite();
  await migrate(db);
  let email: string | null = ADMIN;
  const app = createConstellation({
    db,
    snapshots: memorySnapshots(),
    admins: [ADMIN],
    identity: async () => (email === null ? null : { email }),
    models: { available: [{ id: "a" }] },
    formats: [{ id: "entries", label: "Entries", import: ({ content }) => JSON.parse(content) as Entity[] }],
    log: () => {},
  });
  const call = async (path: string, body?: unknown) => {
    const init = body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
    const response = await app.fetch(new Request(`https://constellation.test${path}`, init));
    return { status: response.status, body: (await response.json()) as Answer };
  };
  const stored = async () => Object.fromEntries(await Promise.all(TABLES.map(async (t) => [t, await db.all(`SELECT * FROM ${t}`)])));
  return { db, call, stored, signOut: () => (email = null) };
}

const word = (id: string, translation: string): Entity => ({
  kind: "term",
  value: term(id, at("blog", "ja-JP"), `Word ${id}`, translation),
});

describe("a tab from before the update", () => {
  it("is told to reload when it reads the state, once it's known to be signed in", async () => {
    const { call, signOut } = await office();
    expect(await call("/api/state")).toMatchObject({ status: 400, body: RELOAD });
    signOut();
    expect((await call("/api/state")).status).toBe(401);
    expect((await call("/api/publish", {})).status).toBe(401);
  });

  it("changes nothing with any write that answers the overview, and the same request works when it asks for that", async () => {
    const { db, call, stored } = await office();
    const save = async (...entities: Entity[]) => {
      const answer = await call("/api/drafts", { items: entities.map((after) => ({ after, base: null })) });
      expect(answer.status, answer.body.error).toBe(200);
      return (answer.body.drafts ?? []).map(({ ref, version }) => ({ ref, version }));
    };
    const write = async (path: string, body: object) => {
      const before = await stored();
      for (const query of ["", "?answer=", "?answer=state", "?answer=Overview"]) {
        expect(await call(`${path}${query}`, body), `${path}${query}`).toMatchObject({ status: 400, body: RELOAD });
      }
      expect(await stored(), path).toEqual(before);
      const answer = await call(`${path}?answer=overview`, body);
      expect([answer.status, answer.body.me?.email], `${path}: ${answer.body.error}`).toEqual([200, ADMIN]);
      expect(await stored(), path).not.toEqual(before);
      return answer.body;
    };
    const asked = async (id: string): Promise<string> => {
      const answer = await call("/api/requests?answer=overview", { drafts: await save(word(id, "問")), note: id });
      return answer.body.requests?.find((r) => r.note === id)?.id ?? "";
    };

    const blog: Entity = { kind: "project", value: project("blog", ["ja-JP"]) };
    const drafts = await save(blog, word("one", "いち"));
    const publish = (await call("/api/preview", { drafts })).body.publish as DraftsPreview["publish"];
    await write("/api/publish", { drafts, fingerprint: publish?.fingerprint });
    await write("/api/drafts/discard", { drafts: await save(word("off", "捨")) });
    await write("/api/import", { format: "entries", scope: entityScope(blog), content: JSON.stringify([word("two", "に")]) });
    await write("/api/requests", { drafts: await save(word("three", "さん")), note: "" });
    await write(`/api/requests/${await asked("four")}/approve`, { note: "" });
    await write(`/api/requests/${await asked("five")}/return`, { comment: "" });
    await write(`/api/requests/${await asked("six")}/withdraw`, {});
    await write("/api/people", { email: "mina@example.com", name: "Mina", grants: [] });
    const flag = { ref: entityRef(word("one", "いち")), at: "2026-12-01" };
    await db.batch([{ sql: "INSERT INTO reviews (ref, reason, at) VALUES (?, 'Its parent changed', ?)", params: [flag.ref, flag.at] }]);
    await write("/api/reviews/keep", { flags: [flag] });
    await write("/api/model-settings", { scope: at("blog", "ja-JP"), settings: { chain: ["a"] }, revision: 0 });
    await write("/api/model-prices", { model: "a", price: { inputPerMillion: 1, outputPerMillion: 2 } });
    await write("/api/projects/blog/pin", { source: "default", release: 1 });

    const grants = [{ project: "blog", source: "default", locale: "*", permissions: ["glossary:read"] }];
    const account = await call("/api/service-accounts", { name: "Build", grants });
    expect(account.status, account.body.error).toBe(200);
    const path = `/api/service-accounts/${account.body.id}`;
    await write(path, { name: "Release build", grants, disabled: false });
    await write(`${path}/identities`, { name: "CI", subject: "service-token:ci" });
    const key = await call(`${path}/keys`, { name: "CI" });
    expect(key.status, key.body.error).toBe(200);
    await write(`${path}/credentials/${key.body.id}/revoke`, {});
  });

  it("asks for a sign-in before it refuses, on every write route", async () => {
    const { call, stored, signOut } = await office();
    const routes = [
      "/api/drafts/discard",
      "/api/import",
      "/api/publish",
      "/api/requests",
      "/api/requests/x/approve",
      "/api/requests/x/return",
      "/api/requests/x/withdraw",
      "/api/people",
      "/api/reviews/keep",
      "/api/model-settings",
      "/api/model-prices",
      "/api/projects/blog/pin",
      "/api/service-accounts/x",
      "/api/service-accounts/x/identities",
      "/api/service-accounts/x/credentials/y/revoke",
    ];
    await call("/api/overview");
    const before = await stored();
    for (const path of routes) expect(await call(path, {}), path).toMatchObject({ status: 400, body: RELOAD });
    expect(await stored()).toEqual(before);
    signOut();
    for (const path of routes) expect((await call(path, {})).status, path).toBe(401);
    for (const path of routes) expect((await call(`${path}?answer=overview`, {})).status, path).toBe(401);
  });

  it("keeps what answers on its own: draft saves, headlines, previews and new accounts and keys", async () => {
    const { call } = await office();
    const saved = await call("/api/drafts", { items: [{ after: { kind: "project", value: project("blog", ["ja-JP"]) }, base: null }] });
    expect(saved.status).toBe(200);
    expect((await call("/api/drafts/headlines", { refs: ["project:blog"] })).status).toBe(200);
    expect((await call("/api/preview", { drafts: saved.body.drafts })).status).toBe(200);
    const account = await call("/api/service-accounts", { name: "Build", grants: [] });
    expect((await call(`/api/service-accounts/${account.body.id}/keys`, { name: "CI" })).status).toBe(200);
    expect(await call("/api/model-prices/refresh", {})).toMatchObject({
      status: 400,
      body: { error: "This installation has no source to read prices from" },
    });
  });

  it("says Not found for a path there is none of, which a newer page reads as an update under way", async () => {
    const { call } = await office();
    for (const path of ["/api/nothing", "/api/publish/now", "/api/service-accounts/a/b"]) {
      expect(await call(path, {}), path).toMatchObject({ status: 404, body: { error: "Not found" } });
    }
    // The same when only its method is new.
    expect(await call("/api/overview", {})).toMatchObject({ status: 405, body: { error: "Method not allowed" } });
  });
});
