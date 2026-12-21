import { beforeEach, describe, expect, it } from "vitest";

import { ALL_LOCALES, type Entity, type GlossaryFormat, builtInFormats, sameScope } from "../src/index.js";
import { sqlite } from "../src/node/index.js";
import { type SignedInUser, type SqlDatabase, createConstellation, memorySnapshots } from "../src/server/index.js";
import { BLOG, BLOG_DE, GLOBAL, SHARED_DE, dnt, rule, project, term } from "./fixtures.js";

const ADMIN = { email: "inger@example.com", name: "Inger" };
const EDITOR = { email: "roberta@example.com", name: "Roberta" };

let user: SignedInUser | null;
let db: SqlDatabase;
let app: ReturnType<typeof createConstellation>;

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
      return { kind: "term", value: { id, scope: target, source, translation, matchCase: false } };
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
  app = createConstellation({
    db,
    snapshots: memorySnapshots(),
    identity: async () => user,
    admins: ["Inger@example.com"],
    formats: [...builtInFormats, termsImport],
  });
});

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await app.fetch(
    new Request(`https://constellation.test${path}`, {
      method,
      headers: body === undefined ? headers : { "content-type": "application/json", ...headers },
      body: body === undefined ? null : JSON.stringify(body),
    }),
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> & { error?: string } };
}

const draft = (after: Entity) => call("POST", "/api/drafts", { items: [{ after }] });
const remove = (ref: string) => call("POST", "/api/drafts", { items: [{ ref, after: null }] });
const publishAll = async (note = "") => {
  const { body } = await call("GET", "/api/state");
  return call("POST", "/api/publish", { refs: (body.drafts as { ref: string }[]).map((d) => d.ref), note });
};
const fetchBundle = (path: string, token?: string) => call("GET", path, undefined, token ? { authorization: `Bearer ${token}` } : {});

async function seedBlog() {
  await draft({ kind: "project", value: project("blog", ["de-DE"]) });
  await draft({ kind: "rule", value: rule("g-voice", "voice", GLOBAL, "Be friendly.") });
  await publishAll("Initial import");
  const { body } = await call("POST", "/api/projects/blog/token", {});
  return String(body.token);
}

describe("server", () => {
  it("needs a signed-in user and JSON bodies", async () => {
    user = null;
    expect((await call("GET", "/api/state")).status).toBe(401);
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
    expect((await call("POST", "/api/projects/blog/token", {})).status).toBe(401);
    expect((await call("POST", "/api/projects/blog/pin", { release: 1 })).status).toBe(401);
    user = EDITOR;
    expect((await call("POST", "/api/projects/blog/pin", { release: 1 })).status).toBe(403);
    expect((await call("GET", "/api/state")).body.delivery).toMatchObject([{ project: "blog", pin: null }]);
  });

  it("publishes drafts into a numbered release and serves the bundle to token holders", async () => {
    const token = await seedBlog();
    const { body: state } = await call("GET", "/api/state");
    expect(state.drafts).toEqual([]);
    expect(state.releases).toMatchObject([{ project: "blog", number: 1, locales: ["de-DE"], note: "Initial import", by: ADMIN.email }]);
    expect(state.me).toMatchObject({ email: ADMIN.email, admin: true });
    expect((state.releases as object[])[0]).not.toHaveProperty("snapshot");

    expect((await fetchBundle("/glossaries/blog.json")).status).toBe(401);
    expect((await fetchBundle("/glossaries/blog.json", "wrong")).status).toBe(401);
    const bundle = await fetchBundle("/glossaries/blog.json", token);
    expect(bundle.body).toEqual({
      project: "blog",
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
    const { body: after } = await call("GET", "/api/state");
    expect(after.delivery).toEqual([{ project: "blog", pin: null, hasToken: true, fetchedAt: expect.any(String), fetchedRelease: 1 }]);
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
    const { body } = await call("GET", "/api/state");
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
    const plurals = await draft({ kind: "term", value: { ...term("p", SHARED_DE, "a", "b"), plurals: "yes" as unknown as boolean } });
    expect(plurals.body.error).toMatch(/term.plurals/);
    const dntPlurals = await draft({ kind: "dnt", value: { ...dnt("d", GLOBAL, "x"), plurals: null as unknown as boolean } });
    expect(dntPlurals.status).toBe(400);
    expect(dntPlurals.body.error).toMatch(/dnt.plurals/);
    expect((await draft({ kind: "project", value: project("shared", ["de-DE"]) })).status).toBe(400);
    await seedBlog();
    expect((await draft({ kind: "rule", value: rule("g-voice", "voice", BLOG, "Moved") })).status).toBe(400);
  });

  it("keeps plurals true, false and absent on dnt and terms from draft to bundle", async () => {
    const token = await seedBlog();
    const entries: Entity[] = [
      { kind: "dnt", value: { ...dnt("d1", GLOBAL, "Worker"), plurals: true } },
      { kind: "dnt", value: { ...dnt("d2", GLOBAL, "Page"), plurals: false } },
      { kind: "dnt", value: dnt("d3", GLOBAL, "Queue") },
      { kind: "term", value: { ...term("t1", SHARED_DE, "zone", "Zone"), plurals: false } },
      { kind: "term", value: { ...term("t2", SHARED_DE, "edge", "Rand"), plurals: true } },
      { kind: "term", value: term("t3", SHARED_DE, "bot", "Bot", { matchCase: true }) },
    ];
    for (const entry of entries) expect((await draft(entry)).status).toBe(200);
    await publishAll("plurals");

    const { workspace } = (await call("GET", "/api/state")).body as { workspace: { dnt: { id: string }[]; terms: { id: string }[] } };
    const plurals = [...workspace.dnt, ...workspace.terms].map((e) => [e.id, (e as { plurals?: boolean }).plurals]);
    expect(plurals).toEqual([
      ["d1", true],
      ["d2", false],
      ["d3", undefined],
      ["t1", false],
      ["t2", true],
      ["t3", undefined],
    ]);

    const bundle = await fetchBundle("/glossaries/blog.json", token);
    expect(bundle.body.locales).toMatchObject({
      "de-DE": {
        doNotTranslate: [
          { term: "Worker", ignoreCase: true, inflections: true },
          { term: "Page", ignoreCase: true },
          { term: "Queue", ignoreCase: true },
        ],
        preferredTranslations: {
          bot: { translation: "Bot", inflections: true },
          edge: { translation: "Rand", ignoreCase: true, inflections: true },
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
    await call("POST", "/api/people", { email: "Roberta@Example.com", name: "Roberta", grants: [{ project: "shared", locale: "de-DE" }] });
    user = EDITOR;
    const published = await publishAll();
    expect(published.status).toBe(200);
    expect(published.body.releases).toMatchObject([{ number: 1 }, { project: "blog", number: 2, locales: ["de-DE"] }]);
    expect((await call("POST", "/api/projects/blog/token", {})).status).toBe(403);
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
      "Inger rotated the blog access token",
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
    expect(await response.text()).toContain('"data center":\n    "translation": "Rechenzentrum"');
    const { body } = await call("GET", "/api/state");
    expect(body.formats).toEqual([
      { id: "polystella-yaml", label: "PolyStella glossary (YAML)", import: false, export: true },
      { id: "terms", label: "Terms", import: true, export: false },
    ]);
  });

  it("serves pinned and exact releases and leaves README-only releases at the same version", async () => {
    const token = await seedBlog();
    await draft({ kind: "readme", value: { scope: GLOBAL, body: "Hello" } });
    await publishAll("README");
    expect((await call("POST", "/api/projects/blog/pin", { release: 1 })).status).toBe(200);
    expect((await call("POST", "/api/projects/blog/pin", { release: 9 })).status).toBe(400);

    expect((await fetchBundle("/glossaries/blog.json", token)).body.release).toBe(1);
    const exact = await fetchBundle("/glossaries/blog@2.json", token);
    expect(exact.body).toMatchObject({ release: 2, locales: { "de-DE": { version: "1" } } });
    expect((await fetchBundle("/glossaries/blog@7.json", token)).status).toBe(404);

    await call("POST", "/api/projects/blog/pin", { release: null });
    expect((await fetchBundle("/glossaries/blog.json", token)).body.release).toBe(2);
  });

  it("only moves pins of projects you can manage, and moves them on publish", async () => {
    await seedBlog();
    await call("POST", "/api/projects/blog/pin", { release: 1 });
    await call("POST", "/api/people", { email: EDITOR.email, name: "Roberta", grants: [{ project: "shared", locale: "de-DE" }] });
    user = EDITOR;
    await draft({ kind: "term", value: term("t1", SHARED_DE, "data center", "Rechenzentrum") });
    const { body } = await call("GET", "/api/state");
    const refs = (body.drafts as { ref: string }[]).map((d) => d.ref);
    expect((await call("POST", "/api/publish", { refs, movePins: ["blog"] })).status).toBe(403);
    user = ADMIN;
    const published = await call("POST", "/api/publish", { refs, movePins: ["blog"] });
    expect(published.body.delivery).toMatchObject([{ project: "blog", pin: 2 }]);
  });

  it("revokes a deleted project's token and releases a removed locale", async () => {
    const token = await seedBlog();
    await draft({ kind: "project", value: project("blog", ["de-DE", "ja-JP"]) });
    await publishAll();
    await draft({ kind: "project", value: project("blog", ["de-DE"]) });
    const removed = await publishAll();
    expect(removed.body.releases).toMatchObject([{ number: 1 }, { number: 2, locales: ["ja-JP"] }, { number: 3, locales: [] }]);
    expect(Object.keys((await fetchBundle("/glossaries/blog.json", token)).body.locales as object)).toEqual(["de-DE"]);

    await remove("project:blog");
    await publishAll();
    expect((await fetchBundle("/glossaries/blog.json", token)).status).toBe(401);
    expect((await call("GET", "/api/state")).body.delivery).toEqual([]);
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
      sql: "INSERT INTO releases (project, number, locales, note, by, at, snapshot) VALUES ('blog', 2, '[]', '', '', '', 'x')",
    };
    app = createConstellation({
      db,
      identity: async () => user,
      admins: [ADMIN.email],
      snapshots: { ...snapshots, put: async (key, body) => (await snapshots.put(key, body), db.batch([competing])) },
    });
    const raced = await publishAll();
    expect(raced.status).toBe(409);
    expect(raced.body.error).toMatch(/same time/);
    const { body } = await call("GET", "/api/state");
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
    const scopes = [
      GLOBAL,
      BLOG,
      SHARED_DE,
      BLOG_DE,
      { project: "shared", locale: "ja-JP" },
      { project: "blog", locale: "ja-JP" },
      { project: "www", locale: "global" },
    ];
    await call("POST", "/api/drafts", { items: scopes.map((scope) => ({ after: { kind: "readme", value: { scope, body: huge } } })) });
    user = EDITOR;
    const { body } = await call("GET", "/api/state");
    const refs = (body.drafts as { ref: string }[]).map((d) => d.ref);
    expect((await call("POST", "/api/requests", { refs })).status).toBe(413);
  });

  it("checks what import plugins return", async () => {
    app = createConstellation({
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
    const { body } = await call("POST", "/api/projects/blog/token", {});
    const bundle = await call("GET", "/glossaries/blog.json", undefined, { authorization: `bearer ${String(body.token)}` });
    expect(Object.keys(bundle.body.locales as object)).toEqual(["de-DE"]);
    expect((await call("POST", "/api/projects/blog/pin", { release: true })).status).toBe(400);
  });
});

describe("server edge cases", () => {
  const grant = (email: string, grants: { project: string; locale: string }[], name = "Roberta") =>
    call("POST", "/api/people", { email, name, grants });
  const stateOf = async () => (await call("GET", "/api/state")).body;

  it("lets anyone discard anyone's draft, and ignores unknown refs", async () => {
    await seedBlog();
    await draft({ kind: "rule", value: rule("x", "x", GLOBAL, "X") });
    user = EDITOR;
    expect((await call("POST", "/api/drafts/discard", { refs: ["rule:x", "rule:never-existed"] })).body.drafts).toEqual([]);
    expect((await call("POST", "/api/drafts/discard", { refs: [] })).body.drafts).toEqual([]);
    expect((await call("POST", "/api/drafts/discard", {})).status).toBe(200);
  });

  it("rejects a publish that mixes permitted and denied changes and writes nothing", async () => {
    await seedBlog();
    await grant(EDITOR.email, [{ project: "shared", locale: "de-DE" }]);
    user = EDITOR;
    await draft({ kind: "term", value: term("t1", SHARED_DE, "data center", "Rechenzentrum") });
    await draft({ kind: "rule", value: rule("g-dates", "dates", GLOBAL, "ISO dates.") });
    const before = await stateOf();
    const refs = (before.drafts as { ref: string }[]).map((d) => d.ref);
    expect(refs).toHaveLength(2);

    const denied = await call("POST", "/api/publish", { refs, note: "both" });
    expect(denied.status).toBe(403);
    expect(denied.body.error).toMatch(/shared:global/);
    expect(denied.body.error).not.toMatch(/shared:de-DE/);

    const after = await stateOf();
    expect(after.workspace).toEqual(before.workspace);
    expect(after.releases).toEqual(before.releases);
    expect(after.events).toEqual(before.events);
    expect(after.drafts).toEqual(before.drafts);

    expect((await call("POST", "/api/publish", { refs: [refs[0]] })).status).toBe(200);
  });

  it("rejects publishing nothing or only unknown refs", async () => {
    await seedBlog();
    expect((await call("POST", "/api/publish", { refs: [] })).status).toBe(400);
    expect((await call("POST", "/api/publish", { refs: ["rule:nope"] })).status).toBe(400);
    expect((await call("POST", "/api/publish", {})).status).toBe(400);
  });

  it("serves a release number only for its own project", async () => {
    const blogToken = await seedBlog();
    await draft({ kind: "rule", value: rule("b-tone", "tone", BLOG, "Short.") });
    await publishAll();
    await draft({ kind: "project", value: project("www", ["de-DE"]) });
    await publishAll();
    const { body } = await call("POST", "/api/projects/www/token", {});
    const wwwToken = String(body.token);
    const releases = (await stateOf()).releases as { project: string; number: number }[];
    expect(releases.map((r) => `${r.project}@${r.number}`)).toEqual(["blog@1", "blog@2", "www@1"]);

    expect((await fetchBundle("/glossaries/www@1.json", wwwToken)).body.project).toBe("www");
    expect((await fetchBundle("/glossaries/www@2.json", wwwToken)).status).toBe(404);
    expect((await fetchBundle("/glossaries/blog@2.json", blogToken)).body.release).toBe(2);
    expect((await fetchBundle("/glossaries/blog@0.json", blogToken)).status).toBe(404);
    expect((await fetchBundle("/glossaries/www.json", blogToken)).status).toBe(401);
    expect((await fetchBundle("/glossaries/www@1.json", blogToken)).status).toBe(401);
    expect((await fetchBundle("/glossaries/ghost.json", blogToken)).status).toBe(401);
  });

  it("answers 404 for a token holder whose project has no release yet", async () => {
    await draft({ kind: "project", value: project("blog", []) });
    expect((await publishAll()).body.releases).toEqual([]);
    expect((await fetchBundle("/glossaries/blog.json", "anything")).status).toBe(401);
    const { body } = await call("POST", "/api/projects/blog/token", {});
    const response = await fetchBundle("/glossaries/blog.json", String(body.token));
    expect(response.status).toBe(404);
    expect(response.body.error).toMatch(/no release/);
  });

  it("rejects exports of unknown projects, unused locales and bad parameters", async () => {
    await seedBlog();
    const exportOf = (query: string) => app.fetch(new Request(`https://constellation.test/api/export?${query}`));
    const ok = await exportOf("format=polystella-yaml&project=blog&locale=de-de");
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-disposition")).toContain("blog-de-DE.yaml");
    for (const query of [
      "format=polystella-yaml&project=ghost&locale=de-DE",
      "format=polystella-yaml&project=blog&locale=ja-JP",
      "format=polystella-yaml&project=shared&locale=de-DE",
      "format=polystella-yaml&project=blog",
      "format=polystella-yaml&locale=de-DE",
      "format=polystella-yaml&project=blog&locale=not%20a%20locale",
      "format=polystella-yaml&project=a%2Fb&locale=de-DE",
      "format=nope&project=blog&locale=de-DE",
      "format=&project=blog&locale=de-DE",
      "project=blog&locale=de-DE",
    ]) {
      const response = await exportOf(query);
      expect(response.status, query).toBe(400);
      expect(((await response.json()) as { error: string }).error, query).toEqual(expect.any(String));
    }
  });

  it("needs sign-in to export and only exports published state", async () => {
    await draft({ kind: "project", value: project("blog", ["de-DE"]) });
    const url = "https://constellation.test/api/export?format=polystella-yaml&project=blog&locale=de-DE";
    expect((await app.fetch(new Request(url))).status).toBe(400);
    user = null;
    expect((await app.fetch(new Request(url))).status).toBe(401);
  });

  it("validates publish grants for people", async () => {
    const people = async () => (await stateOf()).people as { email: string; name: string; grants: unknown[] }[];
    const bad: [string, unknown][] = [
      ["bad locale", [{ project: "blog", locale: "de_DE" }]],
      ["empty locale", [{ project: "blog", locale: "" }]],
      ["missing locale", [{ project: "blog" }]],
      ["missing project", [{ locale: "de-DE" }]],
      ["bad project", [{ project: "a b", locale: "de-DE" }]],
      ["project wildcard in a pattern", [{ project: "bl*", locale: "*" }]],
      ["locale wildcard in a pattern", [{ project: "blog", locale: "de-*" }]],
      ["non-object grant", ["blog"]],
      ["number locale", [{ project: "blog", locale: 5 }]],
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
      { project: "*", locale: "*" },
      { project: "shared", locale: "global" },
      { project: "blog", locale: "de-de" },
      { project: "*", locale: "global" },
    ]);
    expect(result.status).toBe(200);
    const saved = (result.body.people as { email: string; grants: unknown[] }[]).find((p) => p.email === EDITOR.email);
    expect(saved?.grants).toEqual([
      { project: "*", locale: "*" },
      { project: "shared", locale: "global" },
      { project: "blog", locale: "de-DE" },
      { project: "*", locale: "global" },
    ]);
  });

  it("makes grants matter: an all-locales grant publishes Global but not a shared locale", async () => {
    await seedBlog();
    await grant(EDITOR.email, [{ project: "shared", locale: "global" }]);
    user = EDITOR;
    await draft({ kind: "term", value: term("t", SHARED_DE, "edge", "Rand") });
    expect((await publishAll()).status).toBe(403);
    await call("POST", "/api/drafts/discard", { refs: ["term:t"] });
    await draft({ kind: "rule", value: rule("g-dates", "dates", GLOBAL, "ISO.") });
    expect((await publishAll()).status).toBe(200);
  });

  it("refuses grants that aren't a list instead of clearing them", async () => {
    await grant(EDITOR.email, [{ project: "blog", locale: "*" }]);
    expect((await call("POST", "/api/people", { email: EDITOR.email, name: "Roberta", grants: "everything" })).status).toBe(400);
    const person = ((await call("GET", "/api/state")).body.people as { email: string; grants: unknown[] }[]).find(
      (p) => p.email === EDITOR.email,
    );
    expect(person?.grants).toEqual([{ project: "blog", locale: "*" }]);
  });
});
