// Web APIs only: tests/openapi.test.ts runs this on the source with SQLite, and tests/workerd/openapi.test.ts on the built
// package with D1 and R2. Every answer is also checked against the document by `conforming`.
import { beforeAll, describe, expect, it } from "vitest";

import openapi from "../../openapi.json" with { type: "json" };
import { type Entity, INFLECTION_SCOPE, deletionImpact, previewDigest } from "../../src/index.js";
import type {
  Constellation,
  ConstellationOptions,
  ConstellationState,
  SnapshotStore,
  SqlDatabase,
  createConstellation,
  passkeys,
} from "../../src/server/index.js";
import { asSeenNow } from "../fixtures.js";
import { conforming } from "./conforming.js";

export interface OpenApiHost {
  createConstellation: typeof createConstellation;
  passkeys: typeof passkeys;
  storage(): { db: SqlDatabase; snapshots: SnapshotStore };
}

const ORIGIN = "https://constellation.test";
const ADMIN = "inger@example.com";
const DOCUMENT_PATH = "/api/v1/openapi.json";

const down = (): Promise<never> => Promise.reject(new Error("storage is down"));

const SHARED_SCOPE = { project: "shared", source: "all", locale: "global" };
const PROJECT = {
  id: "bookshop",
  name: "Bookshop",
  locales: ["fr-FR"],
  sourceLocale: "en-GB",
  useShared: { rules: true, dnt: true, terms: true },
  sources: [
    { id: "default", name: "Default" },
    { id: "mobile", name: "Mobile" },
  ],
};
const rule = (id: string, extra: { send: "always" | "contains" | "matches"; terms?: string[]; pattern?: string }): Entity => ({
  kind: "rule",
  value: { id, ruleId: id, scope: SHARED_SCOPE, category: id, instruction: "Be warm.", terms: [], pattern: "", ...extra },
});
// Every shape an entry of a bundle can have, so a field the document lacks fails here.
const ENTITIES: Entity[] = [
  { kind: "project", value: PROJECT },
  rule("tone", { send: "always" }),
  rule("prices", { send: "contains", terms: ["price"] }),
  rule("digits", { send: "matches", pattern: "\\d" }),
  { kind: "dnt", value: { id: "d1", scope: SHARED_SCOPE, term: "API" } },
  { kind: "dnt", value: { id: "d2", scope: SHARED_SCOPE, term: "Bookshop", ignoreCase: true, inflections: true } },
  { kind: "term", value: { id: "t1", scope: { ...SHARED_SCOPE, locale: "fr-FR" }, source: "Basket", translation: "Panier" } },
  {
    kind: "term",
    value: {
      id: "t2",
      scope: { ...SHARED_SCOPE, locale: "fr-FR" },
      source: "Shop",
      translation: "Boutique",
      otherTranslations: ["Magasin"],
      warnOnly: true,
    },
  },
  {
    kind: "inflection",
    value: { language: "en", scope: INFLECTION_SCOPE, suffixes: [["y", "ies"]], words: [["child", "children"]] },
  },
];

export function defineOpenApiScenario(host: OpenApiHost, where: string): void {
  const create = conforming(host.createConstellation);

  describe(`the OpenAPI document and the answers it describes ${where}`, () => {
    let db: SqlDatabase;
    let snapshots: SnapshotStore;
    let app: Constellation;
    let routes: string[] = [];
    let reader: string;
    let translator: string;

    const build = (options: Partial<ConstellationOptions> = {}): Constellation =>
      create({
        db,
        snapshots,
        admins: [ADMIN],
        identity: async () => ({ email: ADMIN }),
        log: ({ route }) => routes.push(route),
        ...options,
      });
    const get = (path: string, key?: string, on = app, method = "GET") =>
      on.fetch(new Request(`${ORIGIN}${path}`, { method, ...(key ? { headers: { authorization: `Bearer ${key}` } } : {}) }));
    const post = async (path: string, body: unknown) => {
      const headers = { "content-type": "application/json" };
      const response = await app.fetch(new Request(`${ORIGIN}${path}`, { method: "POST", headers, body: JSON.stringify(body) }));
      expect(response.status).toBe(200);
      return (await response.json()) as ConstellationState & { key: { secret: string } };
    };
    const publish = async (...entities: Entity[]) => {
      const read = async () => (await (await get("/api/state")).json()) as ConstellationState;
      await post("/api/drafts", await asSeenNow({ items: entities.map((after) => ({ after })) }, read));
      const state = await read();
      // A removal is published with the digest of its preview, as the publish dialog does.
      const confirm = await previewDigest(state.workspace, state.drafts, deletionImpact(state, state.drafts));
      await post("/api/publish", { drafts: state.drafts, note: "", confirm });
    };
    const account = async (name: string, permission: string) => {
      const grants = [{ project: "bookshop", source: "*", locale: "*", permissions: [permission] }];
      return (await post("/api/service-accounts", { name, grants, key: { name } })).key.secret;
    };

    beforeAll(async () => {
      ({ db, snapshots } = host.storage());
      app = build();
      await publish(...ENTITIES);
      reader = await account("Build", "glossary:read");
      translator = await account("CI", "translate");
    });

    // Runs first: the app builds the document once and keeps it, so this installation must be the one that builds it.
    it("holds nothing about an installation", async () => {
      const other = build({
        identity: host.passkeys({ origin: ORIGIN }),
        models: { available: [{ id: "a-model-of-this-installation" }] },
        translator: () => ({ modelId: "a-model-of-this-installation", translate: down }),
        translationLimits: { texts: 7, timeMs: 123_456 },
      });
      expect(await (await get(DOCUMENT_PATH, undefined, other)).json()).toEqual(openapi);
    });

    it("is served to anyone, the same as openapi.json", async () => {
      routes = [];
      const response = await get(DOCUMENT_PATH);
      expect(response.status).toBe(200);
      expect(response.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
      expect(await response.json()).toEqual(openapi);
      expect((await get(DOCUMENT_PATH, undefined, app, "HEAD")).status).toBe(200);
      expect((await get(DOCUMENT_PATH, "cst_wrong")).status).toBe(200);
      expect(routes).toEqual([DOCUMENT_PATH, DOCUMENT_PATH, DOCUMENT_PATH]);
      expect((await get(DOCUMENT_PATH, undefined, app, "POST")).status).toBe(401);
    });

    it("is served while storage is down", async () => {
      const broken = build({ db: { all: down, batch: down }, snapshots: { put: down, get: down } });
      expect((await get(DOCUMENT_PATH, undefined, broken)).status).toBe(200);
      expect((await get("/health", undefined, broken)).status).toBe(200);
      expect((await get("/ready", undefined, broken)).status).toBe(503);
    });

    it("describes health and readiness", async () => {
      expect((await get("/health")).status).toBe(200);
      expect((await get("/ready")).status).toBe(200);
      expect((await get("/ready", undefined, build({ admins: [] }))).status).toBe(503);
    });

    it("describes a body that isn't JSON", async () => {
      const on = build({ models: { available: [{ id: "alpha" }] }, translator: () => ({ modelId: "alpha", translate: down }) });
      const headers = { authorization: `Bearer ${translator}`, "content-type": "text/plain" };
      const response = await on.fetch(new Request(`${ORIGIN}/api/v1/translate`, { method: "POST", headers, body: "Hello" }));
      expect(response.status).toBe(415);
    });

    it("describes a bundle and why one isn't there", async () => {
      const latest = await get("/glossaries/bookshop/default.json", reader);
      expect(latest.status).toBe(200);
      const bundle = (await latest.json()) as { inflectionRules?: object; locales: Record<string, object> };
      expect(Object.keys(bundle)).toContain("inflectionRules");
      expect((await get("/glossaries/bookshop/default@1.json", reader)).status).toBe(200);
      expect((await get("/glossaries/bookshop/default@9.json", reader)).status).toBe(404);
      expect((await get("/glossaries/bookshop/nothing.json", reader)).status).toBe(404);
      expect((await get("/glossaries/bookshop/default.json", translator)).status).toBe(404);
      expect((await get("/glossaries/bookshop/default.json")).status).toBe(401);
      expect((await get("/glossaries/bookshop/default.json", undefined, build({ identity: async () => null }))).status).toBe(401);

      await publish({ kind: "project", value: { ...PROJECT, sources: PROJECT.sources.slice(0, 1) } });
      expect((await get("/glossaries/bookshop/mobile.json", reader)).status).toBe(410);
      expect((await get("/glossaries/bookshop/mobile@1.json", reader)).status).toBe(410);
    });
  });
}
