// Web APIs only: tests/screen-reads.test.ts runs this on the source with SQLite, and tests/workerd/screen-reads.test.ts on the
// built package with D1. What the workspace's screens load: the workspace itself, and what a glossary, an entry and a request say.
import { beforeEach, describe, expect, it } from "vitest";

import { type Entity, type PublishGrant, type Scope, entityRef, scopeKey, scopeOfKey } from "../../src/index.js";
import type { OpenedRequest } from "../../src/server/drafts.js";
import type { ConstellationOverview } from "../../src/server/handler.js";
import type { SnapshotStore, SqlDatabase, createConstellation } from "../../src/server/index.js";
import type { LayerGlossary, SameText, WorkspaceSummary } from "../../src/server/overview.js";
import { publishEntities, raiseReview, retireSource, saveDraft, savePerson } from "../../src/server/store.js";
import { GLOBAL, at, change, dnt, marker, previewing, project, rule, term } from "../fixtures.js";
import { conforming } from "./conforming.js";

export interface ScreenReadsHost {
  createConstellation: typeof createConstellation;
  storage(): { db: SqlDatabase; snapshots: SnapshotStore };
}

const ADMIN = "inger@example.com";
const EDITOR = "roberta@example.com";
const MOBILE_EDITOR = "mina@example.com";
const DELETED_EDITOR = "gina@example.com";
const READER = "nils@example.com";
const GRANTS: Record<string, PublishGrant[]> = {
  [EDITOR]: [{ project: "blog", source: "*", locale: "de-DE" }],
  [MOBILE_EDITOR]: [{ project: "blog", source: "mobile", locale: "*" }],
  // For a content source and a project that were deleted since.
  [DELETED_EDITOR]: [
    { project: "blog", source: "old", locale: "*" },
    { project: "gone", source: "*", locale: "*" },
  ],
  [READER]: [],
};
const NAMES: Record<string, string> = {
  [ADMIN]: "Inger",
  [EDITOR]: "Roberta Rossi",
  [MOBILE_EDITOR]: "Mina Minh",
  [DELETED_EDITOR]: "Gina Gone",
  [READER]: "Nils Nobody",
};

const BLOG_DE = "blog:all:de-DE";
const aTerm = (id: string, layer: string, source: string, translation = "x"): Entity => ({
  kind: "term",
  value: term(id, scopeOfKey(layer), source, translation),
});
const tone = (id: string, scope: Scope, instruction: string): Entity => ({ kind: "rule", value: rule(id, "tone", scope, instruction) });
const aDnt = (id: string, layer: string, text = `Word ${id}`): Entity => ({ kind: "dnt", value: dnt(id, scopeOfKey(layer), text) });
const glossaryOf = (...layers: string[]): string => `/api/glossary?${layers.map((l) => `layer=${l}`).join("&")}`;

export function defineScreenReadsScenario(host: ScreenReadsHost, where: string): void {
  const create = previewing(conforming(host.createConstellation));
  describe(`what the screens load ${where}`, () => {
    let db: SqlDatabase;
    let app: ReturnType<typeof createConstellation>;
    /** Runs after every read of the database. */
    let afterRead: ((sql: string) => Promise<unknown>) | undefined;
    /** Runs before each read, with its SQL. */
    let beforeRead: ((sql: string) => Promise<unknown>) | undefined;

    async function call<T = Record<string, unknown>>(path: string, body?: unknown, as: string | null = ADMIN) {
      const init = body === undefined ? {} : { method: "POST", body: JSON.stringify(body) };
      const headers = { "content-type": "application/json", ...(as === null ? {} : { "x-test-person": as }) };
      const response = await app.fetch(new Request(`https://constellation.test${path}`, { ...init, headers }));
      const text = await response.text();
      return { status: response.status, headers: response.headers, text, body: JSON.parse(text) as T & { error?: string; code?: string } };
    }
    const read = async <T>(path: string, as = ADMIN): Promise<T> => {
      const { status, body, text } = await call<T>(path, undefined, as);
      expect(status, text).toBe(200);
      return body;
    };
    const workspace = (as?: string) => read<WorkspaceSummary>("/api/workspace", as);
    const glossary = (...layers: string[]) => read<LayerGlossary>(glossaryOf(...layers));
    const write = async (path: string, body: object, as = ADMIN) => {
      const answer = await call<ConstellationOverview>(`${path}?answer=overview`, body, as);
      expect(answer.status, answer.body.error).toBe(200);
      return answer.body;
    };
    const save = async (after: Entity, base: Entity | null, as = ADMIN) => {
      const answer = await call<{ drafts: { ref: string; version: string }[] }>("/api/drafts", { items: [{ after, base }] }, as);
      expect(answer.status, answer.body.error).toBe(200);
      return answer.body.drafts.map(({ ref, version }) => ({ ref, version }));
    };
    const publish = async (after: Entity, base: Entity | null) =>
      write("/api/publish", { drafts: await save(after, base), note: "Quarterly wording" });

    beforeEach(async () => {
      const { db: real, snapshots } = host.storage();
      afterRead = beforeRead = undefined;
      db = {
        all: async (sql, params) => {
          await beforeRead?.(sql);
          const rows = await real.all(sql, params);
          await afterRead?.(sql);
          return rows;
        },
        batch: (statements) => real.batch(statements),
      };
      app = create({
        db,
        snapshots,
        admins: [ADMIN],
        identity: async (request) => {
          const machine = request.headers.get("x-test-machine");
          if (machine) return { machine };
          const email = request.headers.get("x-test-person");
          return email ? { email, name: NAMES[email] } : null;
        },
        log: () => {},
      });
      await workspace();
      const tables = ["drafts", "requests", "entities", "publishes", "events", "releases", "reviews", "retired_sources", "people"];
      await db.batch(tables.map((table) => ({ sql: `DELETE FROM ${table}` })));
      const sources = [
        { id: "default", name: "Website" },
        { id: "mobile", name: "Mobile", locales: ["de-DE"] },
      ];
      const entries: Entity[] = [
        { kind: "project", value: project("blog", ["de-DE", "ja-JP"], { name: "Blog", sources }) },
        { kind: "project", value: project("docs", ["de-DE", "fr-FR"], { name: "Docs" }) },
        aTerm("cart", BLOG_DE, "Cart", "Warenkorb"),
        aDnt("cart-kept", "shared:all:global", "CART"),
        tone("tone", GLOBAL, "Be warm."),
        tone("tone-blog", at("blog", "global"), "Be brief."),
        // Left from a content source, a locale and a project that were deleted.
        aDnt("left-source", "blog:old:de-DE"),
        aDnt("left-locale", "docs:default:pt-PT"),
        aDnt("left-project", "gone:all:de-DE"),
      ];
      await db.batch([
        ...publishEntities(
          entries.map((e) => change(null, e)),
          1,
        ),
        { sql: "INSERT INTO publishes (number) VALUES (1)" },
        ...Object.entries(GRANTS).map(([email, grants]) => savePerson({ email, name: NAMES[email] ?? "", grants })),
        savePerson({ email: ADMIN, name: "Inger", grants: [] }),
        retireSource({ project: "blog", source: "old" }),
        retireSource({ project: "gone", source: "default" }),
      ]);
    });

    describe("the workspace", () => {
      it("says who asks, each project as it is with the drafts, and the state of every layer", async () => {
        await save({ kind: "project", value: project("new", ["ja-JP"], { name: "New" }) }, null);
        const drafted = await save(aTerm("mobile", "blog:mobile:de-DE", "Tap"), null, EDITOR);
        const { layers, ...rest } = await workspace(EDITOR);
        const useShared = { rules: true, dnt: true, terms: true };
        const defaultIn = (...locales: string[]) => [{ id: "default", name: "Default", locales, sourceLocale: "en" }];
        expect(rest).toEqual({
          publish: 1,
          me: { email: EDITOR, name: "Roberta Rossi", admin: false },
          projects: [
            {
              ...{ id: "blog", name: "Blog", locales: ["de-DE", "ja-JP"], sourceLocale: "en", useShared },
              sources: [
                { id: "default", name: "Website", locales: ["de-DE", "ja-JP"], sourceLocale: "en" },
                { id: "mobile", name: "Mobile", locales: ["de-DE"], sourceLocale: "en" },
              ],
            },
            { id: "docs", name: "Docs", locales: ["de-DE", "fr-FR"], sourceLocale: "en", useShared, sources: defaultIn("de-DE", "fr-FR") },
            { id: "new", name: "New", locales: ["ja-JP"], sourceLocale: "en", useShared, sources: defaultIn("ja-JP") },
          ],
          sourcesWithEntries: ["blog:mobile", "docs:default"],
        });
        expect(layers).toEqual({
          "blog:mobile:de-DE": { drafts: 1, mark: `1:${Number.parseInt(drafted[0]?.version.slice(0, 8) ?? "", 16).toString(16)}` },
          "new:all:global": { drafts: 1, mark: expect.any(String) as string },
        });
        // The marks today's web app gets, which both compare with a glossary's.
        expect(layers).toEqual((await read<ConstellationOverview>("/api/overview")).layers);
        expect((await workspace()).me).toEqual({ email: ADMIN, name: "Inger", admin: true });
      });

      describe("the languages of a content source", () => {
        const sourcesOf = async (id: string) => (await workspace(READER)).projects.find((p) => p.id === id)?.sources;
        const website = { id: "default", name: "Website" };
        const help = { id: "help", name: "Help pages" };
        /** Settings of a content source that this answer leaves out. */
        const more = { format: "json" as const, fields: ["title"] };
        const store = (value: ReturnType<typeof project>) => db.batch(publishEntities([change(null, { kind: "project", value })], 1));

        it("are its own, or its project's, exactly as stored", async () => {
          const locales = ["zh-Hant-TW", "pt-PT", "pt"];
          const sources = [website, { ...help, ...more, locales: ["pt", "zh-Hant-TW"], sourceLocale: "en-US" }];
          await store(project("shop", locales, { sourceLocale: "en-GB", sources }));
          expect(await sourcesOf("shop")).toEqual([
            { ...website, locales, sourceLocale: "en-GB" },
            { ...help, locales: ["pt", "zh-Hant-TW"], sourceLocale: "en-US" },
          ]);
        });

        it("leave out the original one when neither has it", async () => {
          await store(project("old", ["pt-PT"], { sourceLocale: undefined, sources: [website, { ...help, sourceLocale: "fr-FR" }] }));
          const sources = await sourcesOf("old");
          expect(sources).toEqual([
            { ...website, locales: ["pt-PT"] },
            { ...help, locales: ["pt-PT"], sourceLocale: "fr-FR" },
          ]);
          expect(sources?.map((s) => "sourceLocale" in s)).toEqual([false, true]);
        });

        it("are the drafted ones, and take no more reads", async () => {
          let reads = 0;
          afterRead = async () => reads++;
          await store(project("shop", ["pt-PT", "de-DE"], { sources: [website, help] }));
          await sourcesOf("shop");
          const published = reads;
          const sources = [website, { ...help, locales: ["fr-FR"], sourceLocale: "de-DE" }];
          const drafted = project("shop", ["fr-FR", "pt-PT"], { sourceLocale: "en-GB", sources });
          await db.batch([saveDraft(change(null, { kind: "project", value: drafted }))]);
          expect(await sourcesOf("shop")).toEqual([
            { ...website, locales: ["fr-FR", "pt-PT"], sourceLocale: "en-GB" },
            { ...help, locales: ["fr-FR"], sourceLocale: "de-DE" },
          ]);
          expect([published, reads - published]).toEqual([5, 5]);
        });
      });

      it("never says anything about other people, grants, service accounts, keys, releases or activity", async () => {
        const grants = [{ project: "blog", source: "*", locale: "*", permissions: ["glossary:read"] }];
        const account = await call<{ id: string; key: { id: string; secret: string } }>("/api/service-accounts", {
          ...{ name: "Nightly robot", grants, key: { name: "Vault key" } },
        });
        expect(account.status).toBe(200);
        const link = { name: "Linked machine", subject: "0123abcd.access" };
        await write(`/api/service-accounts/${account.body.id}/identities`, link);
        await publish(tone("tone", GLOBAL, "Be warmer."), tone("tone", GLOBAL, "Be warm."));
        // A project's draft says who made it, and is what this answer is made from.
        const blog = project("blog", ["de-DE", "ja-JP"], { name: "Blog again" });
        await db.batch([saveDraft({ ...change(null, { kind: "project", value: blog }), by: MOBILE_EDITOR })]);
        const asked = await save(aTerm("asked", BLOG_DE, "Ask"), null, EDITOR);
        await write("/api/requests", { drafts: asked, note: "Please approve" }, EDITOR);
        await write("/api/people", { email: "olga@example.com", name: "Olga", grants: GRANTS[EDITOR] });

        const others = [EDITOR, MOBILE_EDITOR, DELETED_EDITOR, "olga@example.com", "Roberta", "Mina", "Gina", "Olga"];
        const credentials = [
          account.body.id,
          account.body.key.id,
          account.body.key.secret,
          "Nightly robot",
          "Vault key",
          link.name,
          link.subject,
        ];
        const history = ["Quarterly wording", "Please approve", "grants", "permissions", "bundles/", "cst_"];
        const overview = (await call("/api/overview")).text;
        for (const as of [READER, ADMIN]) {
          const { status, text, body } = await call("/api/workspace", undefined, as);
          expect(status).toBe(200);
          expect(Object.keys(body).toSorted()).toEqual(["layers", "me", "projects", "publish", "sourcesWithEntries"]);
          const revealed = [...others, ...credentials, ...history, as === ADMIN ? READER : ADMIN].filter((secret) => text.includes(secret));
          expect(revealed, as).toEqual([]);
          expect(text).toContain("Blog again");
        }
        // Or a word that no answer has would prove nothing.
        const inOverview = [...others, "Nightly robot", "Vault key", link.subject, "Quarterly wording", "Please approve", "grants"];
        expect(inOverview.filter((secret) => !overview.includes(secret))).toEqual([]);
      });

      it("answers after three tries while people publish all the time, as the overview does, with the number from before the last", async () => {
        let number = 1;
        for (const path of ["/api/workspace", "/api/overview"]) {
          const seen: number[] = [];
          afterRead = async (sql) => {
            if (sql.includes("MAX(number)")) seen.push(number);
            await db.batch([{ sql: "INSERT INTO publishes (number) VALUES (?)", params: [++number] }]);
          };
          const { publish } = await read<{ publish: number }>(path);
          // Each try looks at the number before and after it.
          expect([seen.length, publish], path).toEqual([6, seen[4]]);
        }
      });
    });

    describe("a glossary", () => {
      it("names whoever made its drafts, and nobody else", async () => {
        await save(aTerm("a", BLOG_DE, "One"), null, EDITOR);
        await save(aTerm("b", BLOG_DE, "Two"), null, EDITOR);
        await save(aTerm("c", "blog:all:ja-JP", "Three"), null, MOBILE_EDITOR);
        await db.batch(
          ["service-account:robot", "left@example.com"].map((by, i) =>
            saveDraft({ ...change(null, aTerm(`by${i}`, BLOG_DE, `By ${i}`)), by }),
          ),
        );
        const { people, drafts } = await glossary(BLOG_DE);
        expect(people).toEqual({ [EDITOR]: "Roberta Rossi" });
        expect(new Set(drafts.map((d) => d.by))).toEqual(new Set([EDITOR, "service-account:robot", "left@example.com"]));
        expect((await glossary("shared:all:global")).people).toEqual({});
        // A draft that moved its entry comes along from another layer, and so does its author.
        const moved = change(aTerm("cart", BLOG_DE, "Cart", "Warenkorb"), aTerm("cart", "docs:all:de-DE", "Cart"));
        await db.batch([saveDraft({ ...moved, by: READER })]);
        expect((await glossary(BLOG_DE)).people).toEqual({ [EDITOR]: "Roberta Rossi", [READER]: "Nils Nobody" });
      });

      it("says what a publish then allows, for admins, narrow grants, deleted content sources and projects, and no grants", async () => {
        const live = [BLOG_DE, "blog:all:global", "blog:mobile:de-DE", "blog:default:ja-JP", "docs:all:de-DE", "shared:all:de-DE"];
        const left = { "blog:old:de-DE": "left-source", "gone:all:de-DE": "left-project" };
        const layers = [...live, "shared:all:global", ...Object.keys(left)];
        const allowed: Record<string, string[]> = {};
        for (const [who, as] of [READER, DELETED_EDITOR, MOBILE_EDITOR, EDITOR, ADMIN].entries()) {
          // Someone before may have published that these go.
          await db.batch(
            publishEntities(
              Object.entries(left).map(([layer, id]) => change(null, aDnt(id, layer))),
              1,
            ),
          );
          const { access } = await read<LayerGlossary>(glossaryOf(...layers), as);
          expect(Object.keys(access)).toEqual(layers);
          for (const [at, layer] of layers.entries()) {
            const old = left[layer as keyof typeof left];
            const entity = aDnt(old ?? `n${who}-${at}`, layer);
            const item = old ? { ref: entityRef(entity), after: null, base: entity } : { after: entity, base: null };
            const saved = await call<{ drafts: { ref: string; version: string }[] }>("/api/drafts", { items: [item] }, as);
            const drafts = saved.body.drafts.map(({ ref, version }) => ({ ref, version }));
            const { status, body } = await call("/api/publish?answer=overview", { drafts, note: "" }, as);
            expect([200, 403], body.error).toContain(status);
            expect(access[layer], `${as} in ${layer}`).toEqual({ publish: status === 200 });
            if (status === 200) (allowed[as] ??= []).push(layer);
            else await write("/api/drafts/discard", { drafts }, as);
          }
        }
        expect(allowed).toEqual({
          [MOBILE_EDITOR]: ["blog:mobile:de-DE"],
          [EDITOR]: [BLOG_DE, "blog:mobile:de-DE", "blog:old:de-DE"],
          [ADMIN]: layers,
        });
      });

      it("has the flags of its own entries, and a count that tells when someone keeps one, which refuses nobody's save or publish", async () => {
        const blog = "blog:all:global";
        const own = tone("tone-blog", at("blog", "global"), "Be brief.");
        await publish(tone("tone", GLOBAL, "Be warmer."), tone("tone", GLOBAL, "Be warm."));
        const before = await glossary(blog, "shared:all:global");
        const flag = { ref: "rule:tone-blog", reason: "changed", at: expect.any(String) as string };
        expect(before.reviews).toEqual([flag]);
        expect(before.layers[blog]).toEqual({ drafts: 0, mark: "0:0", flags: 1 });
        expect(before.layers["shared:all:global"]).toEqual({ drafts: 0, mark: "0:0" });
        expect((await glossary("shared:all:global", BLOG_DE)).reviews).toEqual([]);
        const started = await workspace();
        expect(started.layers).toEqual({ [blog]: before.layers[blog] });

        // Someone else opened the rule, and someone previewed a publish, before it's kept.
        const word = await save(aTerm("other", BLOG_DE, "Other"), null);
        const preview = await call<{ publish: { fingerprint: string } }>("/api/preview", { drafts: word });
        await write("/api/reviews/keep", { flags: before.reviews.map(({ ref, at }) => ({ ref, at })) });

        const after = await workspace();
        expect(after.publish).toBe(started.publish);
        expect(after.layers[blog]).toBeUndefined();
        expect(await glossary(blog)).toMatchObject({ reviews: [], layers: { [blog]: { drafts: 0, mark: "0:0" } } });
        await save(tone("tone-blog", at("blog", "global"), "Be very brief."), own, EDITOR);
        await write("/api/publish", { drafts: word, note: "", fingerprint: preview.body.publish.fingerprint });
      });

      it("counts each flag still there, beside drafts and a moved entry, the same as the workspace does", async () => {
        const kept = aDnt("flagged", BLOG_DE);
        const older = { ref: "term:cart", reason: "changed", at: "2026-12-02" } as const;
        const newer = { ref: "dnt:flagged", reason: "unmatched", at: "2026-12-03" } as const;
        await db.batch([...publishEntities([change(null, kept)], 1), raiseReview(newer), raiseReview(older)]);
        await save(aTerm("beside", BLOG_DE, "Beside"), null);
        await db.batch([saveDraft(change(aTerm("cart", BLOG_DE, "Cart", "Warenkorb"), aTerm("cart", "docs:all:de-DE", "Cart")))]);

        const both = await glossary(BLOG_DE);
        expect(both.reviews).toEqual([older, newer]);
        const mark = both.layers[BLOG_DE];
        expect(mark).toMatchObject({ drafts: 1, moved: expect.any(String) as string, flags: 2 });
        expect((await workspace()).layers[BLOG_DE]).toEqual(mark);

        await write("/api/reviews/keep", { flags: [{ ref: older.ref, at: older.at }] });
        const one = await glossary(BLOG_DE);
        expect(one.reviews).toEqual([newer]);
        expect(one.layers[BLOG_DE]).toEqual({ ...mark, flags: 1 });
        expect((await workspace()).layers[BLOG_DE]).toEqual(one.layers[BLOG_DE]);
      });
    });

    describe("a layer that isn't there", () => {
      it("answers 404 with a code for the part that is missing, as the export does", async () => {
        const cases: [layer: string, code: string][] = [
          ["nope:all:global", "PROJECT_NOT_FOUND"],
          ["nope:all:de-DE", "PROJECT_NOT_FOUND"],
          ["blog:nope:global", "SOURCE_NOT_FOUND"],
          ["blog:nope:de-DE", "SOURCE_NOT_FOUND"],
          ["blog:all:fr-FR", "LOCALE_NOT_USED"],
          // The project uses it, and this content source doesn't.
          ["blog:mobile:ja-JP", "LOCALE_NOT_USED"],
          ["shared:all:pt-PT", "LOCALE_NOT_USED"],
          ["gone:all:fr-FR", "PROJECT_NOT_FOUND"],
          ["gone:default:de-DE", "PROJECT_NOT_FOUND"],
        ];
        for (const [layer, code] of cases) {
          const answer = await call(glossaryOf("shared:all:global", layer));
          expect([answer.status, answer.body.code, answer.body.error], layer).toEqual([404, code, expect.any(String)]);
          const { project: id, source, locale } = scopeOfKey(layer);
          if (source !== "all" || locale === "global") continue;
          const file = await call(`/api/export?format=polystella-yaml&project=${id}&locale=${locale}`);
          expect([file.status, file.body.code], `export ${layer}`).toEqual([404, code]);
        }
        expect((await call(glossaryOf("shared:all:pt-PT"))).body.error).toBe("No project uses pt-PT");
        expect((await call(glossaryOf("blog:mobile:ja-JP"))).body.error).toBe("blog/mobile doesn't use ja-JP");
      });

      it("answers an empty glossary for one that is there without entries, published or only drafted", async () => {
        await save({ kind: "project", value: project("new", ["pt-PT"]) }, null);
        const blog = project("blog", ["de-DE", "ja-JP", "fr-FR"], { sources: [{ id: "default", name: "Website" }] });
        // This draft adds a locale and removes a content source, which stays readable until that is published.
        await db.batch([saveDraft(change(null, { kind: "project", value: blog }))]);
        const empty = [
          "docs:all:fr-FR",
          "docs:default:global",
          "new:default:pt-PT",
          "shared:all:pt-PT",
          "blog:default:fr-FR",
          "blog:mobile:de-DE",
        ];
        for (const layer of empty) {
          expect(await glossary(layer), layer).toEqual({
            publish: 1,
            layers: { [layer]: { drafts: 0, mark: "0:0" } },
            ...{ entries: [], drafts: [], reviews: [], people: {} },
            access: { [layer]: { publish: true } },
          });
        }
        // An export has published entries only, so what is only drafted isn't there for it yet.
        for (const [id, locale, code] of [
          ["blog", "fr-FR", "LOCALE_NOT_USED"],
          ["new", "pt-PT", "PROJECT_NOT_FOUND"],
        ] as const) {
          const { status, body } = await call(`/api/export?format=polystella-yaml&project=${id}&locale=${locale}`);
          expect([status, body.code], `export ${id} ${locale}`).toEqual([404, code]);
        }
      });

      it("stays readable while entries or drafts are left in it, or in one it is above", async () => {
        await db.batch([saveDraft(change(null, aDnt("left-draft", "blog:older:ja-JP")))]);
        for (const [layer, found] of [
          ["blog:old:de-DE", 1],
          ["blog:old:global", 0],
          ["docs:default:pt-PT", 1],
          ["docs:all:pt-PT", 0],
          ["gone:all:de-DE", 1],
          ["gone:all:global", 0],
          ["blog:older:ja-JP", 1],
        ] as const) {
          const { entries, drafts } = await glossary(layer);
          expect(entries.length + drafts.length, layer).toBe(found);
        }
        // An export gets what is left too, and the format decides: the built-in one needs a project.
        const file = await call("/api/export?format=polystella-yaml&project=gone&locale=de-DE");
        expect([file.status, file.body.code]).toEqual([400, "NOTHING_TO_EXPORT"]);
      });
    });

    describe("a refusal", () => {
      it("says in a code that nobody is signed in, for every read", async () => {
        const paths = [
          "workspace",
          "overview",
          "drafts",
          "drafts/dnt:x",
          "requests/x",
          "rules/tone/overrides",
          "export",
          "glossary",
          "glossary/same",
        ];
        for (const path of paths) {
          const { status, body } = await call(`/api/${path}`, undefined, null);
          expect([status, body.code], path).toEqual([401, "SIGN_IN_REQUIRED"]);
        }
      });

      it("tells nobody else whether something is there, by any method", async () => {
        const account = await call<{ id: string; key: { secret: string } }>("/api/service-accounts", {
          ...{ name: "Robot", grants: [{ project: "*", source: "*", locale: "*", permissions: ["glossary:read", "glossary:draft"] }] },
          key: { name: "Key" },
        });
        expect(account.status).toBe(200);
        const subject = "4567cdef.access";
        await write(`/api/service-accounts/${account.body.id}/identities`, { name: "Linked machine", subject });
        const [drafted] = await save(aTerm("drafted", BLOG_DE, "Drafted"), null, EDITOR);
        expect(drafted?.ref).toBe("term:drafted");
        await write("/api/requests", { drafts: await save(aTerm("asked", BLOG_DE, "Ask"), null, EDITOR), note: "" }, EDITOR);
        const [request] = (await read<ConstellationOverview>("/api/overview")).requests;
        const callers: [name: string, headers: Record<string, string>][] = [
          ["signed out", {}],
          ["a service account", { authorization: `Bearer ${account.body.key.secret}` }],
          ["a linked machine", { "x-test-machine": subject }],
          ["a wrong key", { authorization: `Bearer cst_${"b".repeat(43)}` }],
        ];
        for (const [there, missing] of [
          ["/api/drafts/term:drafted", "/api/drafts/term:nope"],
          [`/api/requests/${request?.id}`, "/api/requests/nope"],
          ["/api/rules/tone/overrides", "/api/rules/nope/overrides"],
          [glossaryOf("blog:mobile:de-DE"), glossaryOf("blog:nope:de-DE")],
          ["/api/glossary/same?entry=term:cart&project=blog&locale=de-DE", "/api/glossary/same?entry=term:nope&project=nope&locale=fr-FR"],
          ["/api/export?format=polystella-yaml&project=blog&locale=de-DE", "/api/export?format=polystella-yaml&project=nope&locale=de-DE"],
        ] as const) {
          const signedIn = { headers: { "x-test-person": READER } };
          const known = await Promise.all(
            [there, missing].map((path) => app.fetch(new Request(`https://constellation.test${path}`, signedIn))),
          );
          expect(
            known.map(({ status }) => status),
            there,
          ).toEqual([200, 404]);
          const statements: string[] = [];
          beforeRead = async (sql) => statements.push(sql);
          for (const [name, headers] of callers) {
            for (const method of ["GET", "HEAD", "POST", "DELETE"]) {
              const answers = await Promise.all(
                [there, missing].map(async (path) => {
                  const response = await app.fetch(new Request(`https://constellation.test${path}`, { method, headers }));
                  const id = response.headers.get("x-request-id") ?? "";
                  const shown = [...response.headers].filter(([header]) => header !== "x-request-id");
                  return { status: response.status, headers: shown, text: (await response.text()).replace(id, "") };
                }),
              );
              expect(answers[0], `${name}: ${method} ${there}`).toEqual(answers[1]);
              expect(answers[0]?.status, `${name}: ${method} ${there}`).toBe(method === "GET" || method === "HEAD" ? 401 : 405);
            }
          }
          beforeRead = undefined;
          expect(statements, there).toEqual([]);
        }
      });

      it.each([
        ["/api/glossary", 400, "INVALID_REQUEST"],
        ["/api/glossary?layer=blog", 400, "INVALID_REQUEST"],
        ["/api/glossary/same?entry=readme:x&project=blog&locale=de-DE", 400, "INVALID_REQUEST"],
        ["/api/glossary/same?entry=dnt:nope&project=blog&locale=de-DE", 404, "ENTRY_NOT_FOUND"],
        ["/api/glossary/same?entry=term:cart&project=nope&locale=de-DE", 404, "PROJECT_NOT_FOUND"],
        ["/api/glossary/same?entry=term:cart&project=blog&locale=fr-FR", 404, "LOCALE_NOT_USED"],
        ["/api/export?format=nope&project=blog&locale=de-DE", 400, "INVALID_REQUEST"],
        ["/api/export?format=polystella-yaml&project=shared&locale=de-DE", 400, "NOTHING_TO_EXPORT"],
        ["/api/rules/nope/overrides", 404, "RULE_NOT_FOUND"],
        ["/api/drafts/dnt:nope", 404, "DRAFT_NOT_FOUND"],
        ["/api/requests/nope", 404, "REQUEST_NOT_FOUND"],
      ])("has a code: %s", async (path, status, code) => {
        const answer = await call(path);
        expect([answer.status, answer.body.code, answer.body.error]).toEqual([status, code, expect.any(String)]);
        expect(answer.headers.get("retry-after")).toBeNull();
      });

      it("finds an entry that is published between looking for it as published and as drafted", async () => {
        const [saved] = await save(aTerm("fresh", BLOG_DE, "Fresh"), null);
        const lookedForPublished = Promise.withResolvers<void>();
        afterRead = async (sql) => {
          if (sql.includes("FROM entities WHERE ref = ?")) lookedForPublished.resolve();
        };
        beforeRead = async (sql) => {
          if (!sql.includes("FROM drafts WHERE ref = ?")) return;
          await lookedForPublished.promise;
          beforeRead = undefined;
          await db.batch([
            ...publishEntities([change(null, aTerm("fresh", BLOG_DE, "Fresh"))], 2),
            { sql: "DELETE FROM drafts WHERE ref = ?", params: [saved?.ref ?? ""] },
            { sql: "INSERT INTO publishes (number) VALUES (2)" },
          ]);
        };
        const { publish, entries } = await read<SameText>("/api/glossary/same?entry=term:fresh&project=blog&locale=de-DE");
        expect([beforeRead, publish, entries.map((e) => entityRef(e.entity))]).toEqual([undefined, 2, ["term:fresh"]]);
      });

      it("never says an entry isn't there when it is published during the last try", async () => {
        const fresh = aTerm("fresh", BLOG_DE, "Fresh");
        const [saved] = await save(fresh, null);
        let lookedForPublished = Promise.withResolvers<void>();
        let tries = 0;
        afterRead = async (sql) => {
          if (sql.includes("FROM entities WHERE ref = ?")) lookedForPublished.resolve();
        };
        beforeRead = async (sql) => {
          if (!sql.includes("FROM drafts WHERE ref = ?")) return;
          await lookedForPublished.promise;
          lookedForPublished = Promise.withResolvers<void>();
          tries++;
          const promoted = [
            ...publishEntities([change(null, fresh)], 4),
            { sql: "DELETE FROM drafts WHERE ref = ?", params: [saved?.ref ?? ""] },
          ];
          await db.batch([...(tries === 3 ? promoted : []), { sql: "INSERT INTO publishes (number) VALUES (?)", params: [tries + 1] }]);
        };
        const path = "/api/glossary/same?entry=term:fresh&project=blog&locale=de-DE";
        const { status, body, headers } = await call(path);
        expect([tries, status, body.code, headers.get("retry-after")]).toEqual([3, 503, "PUBLISHING_NOW", "2"]);
        afterRead = beforeRead = undefined;
        expect((await read<SameText>(path)).entries.map((e) => entityRef(e.entity))).toEqual(["term:fresh"]);
      });

      it("says when to try again while people keep publishing", async () => {
        let number = 1;
        const sameAs = (entry: string) => `/api/glossary/same?entry=${entry}&project=blog&locale=de-DE`;
        // An entry that isn't found may be one that moved in the last try.
        for (const path of [glossaryOf(BLOG_DE), sameAs("term:cart"), sameAs("term:moving")]) {
          afterRead = () => db.batch([{ sql: "INSERT INTO publishes (number) VALUES (?)", params: [++number] }]);
          const { status, body, headers } = await call(path);
          expect([status, body.code, headers.get("retry-after")], path).toEqual([503, "PUBLISHING_NOW", "2"]);
          const asHead = { method: "HEAD", headers: { "x-test-person": ADMIN } };
          const head = await app.fetch(new Request(`https://constellation.test${path}`, asHead));
          expect([head.status, head.headers.get("retry-after"), await head.text()], path).toEqual([503, "2", ""]);
        }
      });
    });

    it("finds every entry with the text of one, as its draft has it, and refuses to be asked for one content source", async () => {
      const same = (query: string) => read<SameText>(`/api/glossary/same?${query}`);
      const refs = ({ entries, drafts }: SameText) => [...entries.map((e) => entityRef(e.entity)), ...drafts.map((d) => d.ref)].toSorted();
      // A preferred translation wins over a Do not translate entry, so the second looks at both.
      expect(refs(await same("entry=term:cart&project=blog&locale=de-DE"))).toEqual(["term:cart"]);
      expect(refs(await same("entry=dnt:cart-kept&project=blog&locale=de-DE"))).toEqual(["dnt:cart-kept", "term:cart"]);
      expect(refs(await same("entry=dnt:cart-kept&project=docs&locale=global"))).toEqual(["dnt:cart-kept"]);
      expect(refs(await same("entry=rule:tone&project=shared&locale=global"))).toEqual(["rule:tone", "rule:tone-blog"]);
      await save(aDnt("cart-kept", "shared:all:global", "Basket"), aDnt("cart-kept", "shared:all:global", "CART"));
      await save(aTerm("basket", BLOG_DE, "basket"), null);
      expect(refs(await same("entry=dnt:cart-kept&project=blog&locale=de-DE"))).toEqual(["dnt:cart-kept", "dnt:cart-kept", "term:basket"]);
      const one = await call("/api/glossary/same?entry=term:cart&project=blog&source=mobile&locale=de-DE");
      expect([one.status, one.body.code, one.body.error]).toEqual([
        400,
        "INVALID_REQUEST",
        expect.stringContaining("every content source"),
      ]);
    });

    it("looks up the text of a marker, of an entry only in a draft, and the published one of an entry a draft removes", async () => {
      const found = async (entry: string) => {
        const { entries, drafts } = await read<SameText>(`/api/glossary/same?entry=${entry}&project=blog&locale=de-DE`);
        return [...entries.map((e) => entityRef(e.entity)), ...drafts.map((d) => `draft of ${d.ref}`)].toSorted();
      };
      const off: Entity = { kind: "marker", value: marker("off", scopeOfKey(BLOG_DE), "dnt", "cart", "off") };
      await db.batch(publishEntities([change(null, off)], 1));
      await db.batch([saveDraft(change(aDnt("cart-kept", "shared:all:global", "CART"), null))]);
      await save(aTerm("basket", BLOG_DE, "Basket"), null);
      const cart = ["dnt:cart-kept", "draft of dnt:cart-kept", "marker:off", "term:cart"];
      expect(await found("marker:off")).toEqual(cart);
      expect(await found("dnt:cart-kept")).toEqual(cart);
      expect(await found("term:basket")).toEqual(["draft of term:basket"]);
    });

    it("opens a request with its words on each change, and still once it is closed", async () => {
      const drafts = [
        ...(await save(aTerm("asked", BLOG_DE, "Ask"), null, EDITOR)),
        ...(await save(tone("new", at("blog", "de-DE"), "x"), null, EDITOR)),
      ];
      const [asked] = (await write("/api/requests", { drafts, note: "" }, EDITOR)).requests;
      const path = `/api/requests/${asked?.id}`;
      const opened = await read<OpenedRequest>(path, READER);
      expect(opened.status).toBe("pending");
      expect(opened.changes.map(({ ref, scope, kind, title }) => [ref, scopeKey(scope), kind, title])).toEqual([
        ["term:asked", BLOG_DE, "New term", "Ask"],
        ["rule:new", BLOG_DE, "New override", "tone"],
      ]);
      expect(opened).not.toHaveProperty("words");
      await write(`${path}/return`, { comment: "Not yet" });
      const closed = await read<OpenedRequest>(path, READER);
      expect(closed).toMatchObject({ status: "changes", settledBy: ADMIN, comment: "Not yet" });
      expect(closed.changes.map((c) => c.ref)).toEqual(["term:asked", "rule:new"]);
      for (const [action, as] of [
        ["approve", ADMIN],
        ["return", ADMIN],
        ["withdraw", EDITOR],
      ] as const) {
        const { status, body } = await call(`${path}/${action}?answer=overview`, {}, as);
        expect([status, body.code], action).toEqual([409, "REQUEST_CLOSED"]);
      }
    });
  });
}
