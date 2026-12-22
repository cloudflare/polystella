import { beforeEach, describe, expect, it } from "vitest";

import {
  ALL_LOCALES,
  type ContentSource,
  type Entity,
  type GlossaryFormat,
  type Project,
  builtInFormats,
  sameScope,
} from "../src/index.js";
import { sqlite } from "../src/node/index.js";
import { type ConstellationState, type SignedInUser, type SqlDatabase, createConstellation, memorySnapshots } from "../src/server/index.js";
import { BLOG, BLOG_DE, GLOBAL, SHARED_DE, at, dnt, inflection, marker, rule, project, term } from "./fixtures.js";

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

    const { workspace } = (await call("GET", "/api/state")).body as {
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

    const bundle = await fetchBundle("/glossaries/blog.json", token);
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
    expect(await response.text()).toContain('"data center": "Rechenzentrum"');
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
    const scopes = [GLOBAL, BLOG, SHARED_DE, BLOG_DE, at("shared", "ja-JP"), at("blog", "ja-JP"), at("www", "global")];
    const projects = [project("blog", ["de-DE", "ja-JP"]), project("www", ["de-DE"])].map((value) => ({
      after: { kind: "project", value },
    }));
    const readmes = scopes.map((scope) => ({ after: { kind: "readme", value: { scope, body: huge } } }));
    await call("POST", "/api/drafts", { items: [...projects, ...readmes] });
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

describe("content sources", () => {
  const DEFAULT = { id: "default", name: "Default" };
  const MOBILE = { id: "mobile", name: "Mobile app" };
  const blog = (sources: ContentSource[], locales = ["de-DE", "ja-JP"]): Entity => ({
    kind: "project",
    value: project("blog", locales, { sources }),
  });
  const MOBILE_DE = at("blog", "de-DE", "mobile");
  const stateOf = async () => (await call("GET", "/api/state")).body as unknown as ConstellationState;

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
    expect((ok.body as unknown as ConstellationState).drafts[0]?.after).toMatchObject({
      value: { sources: [DEFAULT, { ...MOBILE, locales: ["de-DE"] }] },
    });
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
    const bundleBefore = (await fetchBundle("/glossaries/blog.json", token)).body;
    expect(bundleBefore.locales).toMatchObject({ "de-DE": { preferredTranslations: { basket: "Warenkorb" } } });

    // A draft made before the deletion stays, but can't be published into the deleted source.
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
    expect((await fetchBundle("/glossaries/blog.json", token)).body).toEqual(bundleBefore);
    expect(after.events[0]?.title).toMatch(/published 1 change/);

    expect(after.drafts.map((d) => d.ref)).toEqual(["rule:m-late"]);
    const stale = await call("POST", "/api/publish", { refs: ["rule:m-late"] });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toMatch(/blog has no source mobile.*Discard them/);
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

  it("refuses to approve a request whose source was deleted, and writes nothing", async () => {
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
    const approved = await call("POST", `/api/requests/${id}/approve`, {});
    expect(approved.status).toBe(409);
    expect(approved.body.error).toMatch(/blog has no source mobile/);
    const after = await stateOf();
    expect(after.workspace).toEqual(before.workspace);
    expect(after.releases).toEqual(before.releases);
    expect(after.events).toEqual(before.events);
    expect(after.requests).toMatchObject([{ status: "pending" }]);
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

  it("refuses stale drafts that edit or delete an entry removed with its source", async () => {
    await draft(blog([DEFAULT, MOBILE]));
    await draft({ kind: "rule", value: rule("m", "voice", MOBILE_DE, "Be brief.") });
    await draft({ kind: "term", value: term("t", MOBILE_DE, "basket", "Korb") });
    await publishAll();
    await draft({ kind: "rule", value: rule("m", "voice", MOBILE_DE, "Be briefer.") });
    await remove("term:t");
    await draft(blog([DEFAULT]));
    expect((await call("POST", "/api/publish", { refs: ["project:blog"] })).status).toBe(200);
    const left = ((await stateOf()).drafts as { ref: string }[]).map((d) => d.ref).sort();
    expect(left).toEqual(["rule:m", "term:t"]);
    for (const ref of left) {
      const refused = await call("POST", "/api/publish", { refs: [ref] });
      expect(refused.status, ref).toBe(409);
      expect(refused.body.error, ref).toMatch(/blog has no source mobile/);
    }
    const ws = (await stateOf()).workspace;
    expect([...ws.rules, ...ws.terms]).toEqual([]);
  });

  it("still deletes entries a deleted project left in a source it no longer has", async () => {
    await draft(blog([DEFAULT, MOBILE]));
    await draft({ kind: "rule", value: rule("m", "voice", MOBILE_DE, "Be brief.") });
    await publishAll();
    await remove("project:blog");
    await publishAll();
    await draft(blog([DEFAULT]));
    await publishAll();
    expect((await stateOf()).workspace.rules).toHaveLength(1);
    await remove("rule:m");
    expect((await publishAll()).status).toBe(200);
    expect((await stateOf()).workspace.rules).toEqual([]);
  });

  it("needs grants for the locale entries a source deletion removes", async () => {
    await draft(blog([DEFAULT, MOBILE]));
    await draft({ kind: "rule", value: rule("m", "voice", MOBILE_DE, "Be brief.") });
    await publishAll();
    await call("POST", "/api/people", { email: EDITOR.email, name: "Roberta", grants: [{ project: "blog", locale: "global" }] });
    user = EDITOR;
    await draft(blog([DEFAULT]));
    const refused = await publishAll();
    expect(refused.status).toBe(403);
    expect(refused.body.error).toMatch(/blog:de-DE/);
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
    app = createConstellation({ db: racing, identity: async () => user, admins: [ADMIN.email], snapshots: memorySnapshots() });
    const raced = await publishAll();
    expect(raced.status).toBe(409);
    expect(raced.body.error).toMatch(/same time/);
    const state = await stateOf();
    expect(state.workspace.projects.blog?.sources).toEqual([DEFAULT, MOBILE]);
    expect(state.retiredSources).toEqual([]);
  });

  it("cuts a release when the default source narrows its locales", async () => {
    await draft(blog([DEFAULT]));
    await publishAll();
    const { body } = await call("POST", "/api/projects/blog/token", {});
    const token = String(body.token);
    const wide = (await fetchBundle("/glossaries/blog.json", token)).body;
    expect(Object.keys(wide.locales as object)).toEqual(["de-DE", "ja-JP"]);
    const releases = (await stateOf()).releases.length;
    await draft(blog([{ ...DEFAULT, locales: ["ja-JP"] }]));
    await publishAll();
    expect((await stateOf()).releases.length).toBe(releases + 1);
    expect(Object.keys((await fetchBundle("/glossaries/blog.json", token)).body.locales as object)).toEqual(["ja-JP"]);
    // Narrowing a non-default source changes nothing in the bundle.
    await draft(
      blog([
        { ...DEFAULT, locales: ["ja-JP"] },
        { ...MOBILE, locales: ["de-DE"] },
      ]),
    );
    await publishAll();
    expect((await stateOf()).releases.length).toBe(releases + 1);
  });

  it("keeps a one-source project's bundle at one path segment", async () => {
    const token = await seedBlog();
    expect((await stateOf()).workspace.projects.blog?.sources).toEqual([DEFAULT]);
    expect((await fetchBundle("/glossaries/blog/default.json", token)).status).toBe(404);
    expect((await fetchBundle("/glossaries/blog.json", token)).body).toMatchObject({ project: "blog", release: 1 });
  });
});

describe("entry states and review flags", () => {
  const stateOf = async () => (await call("GET", "/api/state")).body as unknown as ConstellationState;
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
    expect((await fetchBundle("/glossaries/blog.json", token)).body.locales).toMatchObject({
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
    expect(denied.body.error).toMatch(/blog:global/);

    user = ADMIN;
    await call("POST", "/api/people", { email: EDITOR.email, name: "Roberta", grants: [{ project: "blog", locale: "*" }] });
    user = EDITOR;
    const kept = await keep([flag]);
    expect(kept.status).toBe(200);
    const after = kept.body as unknown as ConstellationState;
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
    await call("POST", "/api/people", { email: EDITOR.email, name: "Roberta", grants: [{ project: "blog", locale: "*" }] });
    user = EDITOR;
    const denied = await keep(flags);
    expect(denied.status).toBe(403);
    user = ADMIN;
    const after = await stateOf();
    expect(after.reviews).toEqual(flags);
    expect(after.events.map((e) => e.title)).not.toContain("Roberta kept 2 entries after a parent change");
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
    expect((await fetchBundle("/glossaries/blog.json", token)).body.locales).toMatchObject({
      "de-DE": { styleRules: [{ instruction: "Be warm." }] },
    });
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
    const { body } = await call("GET", "/api/state");
    expect((body.workspace as { inflections: unknown[] }).inflections).toEqual([pt]);
    expect((await remove("inflection:pt")).status).toBe(200);
    expect((await publishAll()).status).toBe(200);
    expect(((await call("GET", "/api/state")).body.workspace as { inflections: unknown[] }).inflections).toEqual([]);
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

  it("needs a project's source locale when it is saved", async () => {
    const { sourceLocale: _sourceLocale, ...withoutSource } = project("blog", ["de-DE"]);
    const missing = await draft({ kind: "project", value: withoutSource });
    expect(missing.status).toBe(400);
    expect(missing.body.error).toMatch(/source locale/);
    expect((await draft({ kind: "project", value: project("blog", ["de-DE"], { sourceLocale: "english" }) })).status).toBe(400);
    expect((await draft({ kind: "project", value: project("blog", ["de-DE"], { sourceLocale: "en-us" }) })).status).toBe(200);
    const { body } = await call("GET", "/api/state");
    expect((body.drafts as { after: { value: Project } }[])[0]?.after.value.sourceLocale).toBe("en-US");
  });
});
