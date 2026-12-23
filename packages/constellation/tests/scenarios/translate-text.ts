// Web APIs only: tests/translate-text.test.ts runs this on the source with SQLite, and tests/workerd/translate-text.test.ts on
// the built package with D1 and R2.
import {
  ModelUnavailableError,
  OutputExhaustedError,
  PermanentProviderError,
  type ProviderResponseInfo,
} from "@cloudflare/polystella-core";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { Entity, Permission, Project } from "../../src/index.js";
import type {
  Constellation,
  ConstellationOptions,
  ConstellationState,
  SnapshotStore,
  SqlDatabase,
  TranslatorLimits,
  createConstellation,
} from "../../src/server/index.js";

export interface TranslateTextHost {
  createConstellation: typeof createConstellation;
  storage(): { db: SqlDatabase; snapshots: SnapshotStore };
}

/** One call the fake provider got. */
interface Call {
  model: string;
  limits: TranslatorLimits;
  target: string;
  system: string;
  prompt: string;
  /** Segment ids and texts, as in the prompt. */
  segments: [string, string][];
  signal: AbortSignal | undefined;
  /** Counts from 1, over the whole test. */
  number: number;
  report(info: ProviderResponseInfo): void;
}

interface Problem {
  code: string;
  message: string;
  segment?: string;
  details?: string[];
}
interface Usage {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  complete: boolean;
  estimatedCostUsd?: number;
}
interface LocaleAnswer {
  status: string;
  content?: string;
  modelsUsed: string[];
  warnings: Problem[];
  errors: Problem[];
  usage: Usage;
  cache: { hits: number; misses: number; bypassed: number };
}
interface Answer {
  requestId: string;
  status: string;
  error?: string;
  code?: string;
  results: Record<string, LocaleAnswer>;
  usage: Usage;
}
interface Logged {
  route: string;
  status: number;
  serviceAccountId?: string;
  error?: string;
  translation?: Record<string, unknown> & { usage: Usage; locales: Record<string, string[]>; code?: string };
}

const ORIGIN = "https://constellation.test";
const ADMIN = "inger@example.com";
const PROVIDER_WORDS = "PROVIDER-WORDS account 1234";
const PRICE = { inputPerMillion: 1, outputPerMillion: 2 };
const MODELS = { available: [{ id: "alpha", price: PRICE }, { id: "beta", price: PRICE }, { id: "gamma" }] };
const JSON_BODY = { "content-type": "application/json" };
const NORDIC = ["cs-CZ", "da-DK", "el-GR", "fi-FI", "hu-HU", "sv-SE"];

const at = (project: string, locale = "global", source = "all") => ({ project, source, locale });
const project = (id: string, locales: string[], extra: Partial<Project> = {}) => ({
  kind: "project" as const,
  value: {
    id,
    name: id,
    locales,
    sourceLocale: "en-GB",
    useShared: { rules: true, dnt: true, terms: true },
    sources: [{ id: "default", name: "Default" }],
    ...extra,
  },
});
const term = (id: string, scope: ReturnType<typeof at>, source: string, translation: string, extra = {}): Entity => ({
  kind: "term",
  value: { id, scope, source, translation, ...extra },
});
const rule = (id: string, scope: ReturnType<typeof at>, instruction: string): Entity => ({
  kind: "rule",
  value: { id, ruleId: id, scope, category: id, instruction, send: "always", terms: [], pattern: "" },
});

const http = (status: number): Error => new Error(`[polystella] Fake request failed: ${status} Down\n${PROVIDER_WORDS}`);
const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** A reply with every segment translated by `say`, reporting 100 tokens in and 10 out. */
const reply = (call: Call, say: (text: string) => string = (text) => `${call.target}: ${text}`): string => {
  call.report({ inputTokens: 100, outputTokens: 10 });
  return call.segments.map(([id, text]) => `@@${id}@@\n${say(text)}\n`).join("\n");
};

export function defineTranslateTextScenario(host: TranslateTextHost, where: string): void {
  describe(`translating plain text ${where}`, () => {
    let db: SqlDatabase;
    let snapshots: SnapshotStore;
    let app: Constellation;
    /** Only translates. */
    let key: string;
    /** Translates and reads glossaries. */
    let readerKey: string;
    let calls: Call[];
    let provider: (call: Call) => string | Promise<string>;
    let logged: Logged[];

    const build = (options: Partial<ConstellationOptions> = {}): Constellation =>
      host.createConstellation({
        db,
        snapshots,
        admins: [ADMIN],
        identity: async () => ({ email: ADMIN }),
        models: MODELS,
        log: (record) => logged.push(JSON.parse(JSON.stringify(record)) as Logged),
        translator: (model, limits) => ({
          // Another id than the chain's: usage and prices must follow the chain.
          modelId: `upstream/${model}`,
          async translate(system, prompt, signal, onResponse) {
            const call: Call = {
              model,
              limits,
              system,
              prompt,
              signal,
              target: /^Translate from .* \(([\w-]+)\)\.$/m.exec(system)?.[1] ?? "?",
              segments: prompt
                .split(/^@@(\d+)@@$/m)
                .slice(1)
                .flatMap((id, i, parts): [string, string][] => (i % 2 === 0 ? [[id, (parts[i + 1] ?? "").trim()]] : [])),
              number: calls.length + 1,
              report: (info) => onResponse?.(info),
            };
            calls.push(call);
            return provider(call);
          },
        }),
        ...options,
      });

    async function admin(path: string, body: unknown): Promise<ConstellationState> {
      const response = await app.fetch(new Request(`${ORIGIN}${path}`, { method: "POST", headers: JSON_BODY, body: JSON.stringify(body) }));
      const answer = (await response.json()) as ConstellationState & { error?: string };
      expect(response.status, answer.error).toBe(200);
      return answer;
    }
    async function publish(...entities: Entity[]): Promise<ConstellationState> {
      const { drafts } = await admin("/api/drafts", { items: entities.map((after) => ({ after })) });
      return admin("/api/publish", { refs: drafts.map((d) => d.ref), note: "" });
    }
    const pin = (id: string, release: number | null) => admin(`/api/projects/${id}/pin`, { source: "default", release });
    async function setModels(scope: ReturnType<typeof at>, settings: object | null): Promise<void> {
      const state = (await (await app.fetch(new Request(`${ORIGIN}/api/state`))).json()) as ConstellationState;
      const current = state.modelSettings.find((r) => r.scope.project === scope.project && r.scope.locale === scope.locale);
      await admin("/api/model-settings", { scope, settings, revision: current?.revision ?? 0 });
    }
    async function createKey(...permissions: Permission[]): Promise<string> {
      const grants = [{ project: "*", source: "*", locale: "*", permissions }];
      const answer = await admin("/api/service-accounts", { name: permissions.join(), grants, key: { name: "CI" } });
      return (answer as unknown as { key: { secret: string } }).key.secret;
    }

    /** One translation request, checked against its one log record. */
    async function translate(
      body: Record<string, unknown> | string,
      { as = key, on = app, signal }: { as?: string; on?: Constellation; signal?: AbortSignal } = {},
    ) {
      logged = [];
      const response = await on.fetch(
        new Request(`${ORIGIN}/api/v1/translate`, {
          method: "POST",
          headers: { ...JSON_BODY, authorization: `Bearer ${as}` },
          body: typeof body === "string" ? body : JSON.stringify({ project: "bookshop", ...body }),
          ...(signal ? { signal } : {}),
        }),
      );
      const text = await response.text();
      const answer = JSON.parse(text) as Answer;
      expect(answer.requestId).toBe(response.headers.get("x-request-id"));
      const own = logged.filter((r) => r.route === "/api/v1/translate");
      expect(own).toHaveLength(1);
      const record = own[0] as Logged;
      expect(record.status).toBe(response.status);
      const line = JSON.stringify(record);
      const sent = typeof body === "string" ? [] : String(body.content).split(/\s*\n\s*\n\s*/);
      const translated = Object.values(answer.results ?? {}).flatMap((r) => (r.content ? [r.content] : []));
      for (const words of [...sent, ...translated, "Basket", "Panier", "British", PROVIDER_WORDS, as])
        if (words.trim() !== "") expect(line).not.toContain(words.trim());
      expect(text).not.toContain(PROVIDER_WORDS);
      return { status: response.status, answer, record, text };
    }
    const locale = (answer: Answer, tag: string): LocaleAnswer => {
      const result = answer.results?.[tag];
      if (!result) throw new Error(`no result for ${tag}: ${JSON.stringify(answer)}`);
      return result;
    };

    beforeAll(async () => {
      ({ db, snapshots } = host.storage());
      logged = [];
      calls = [];
      app = build();
      await publish(
        project("bookshop", ["fr-FR", "pt-PT"], {
          sources: [
            { id: "default", name: "Default" },
            { id: "guides", name: "Guides", sourceLocale: "de-DE" },
          ],
        }),
        project("busy", NORDIC),
        term("basket-fr", at("bookshop", "fr-FR"), "Basket", "Panier"),
        term("wish-fr", at("bookshop", "fr-FR"), "Wishlist", "Liste de souhaits", { inflections: true }),
        { kind: "dnt", value: { id: "d1", scope: at("shared"), term: "Bookshop" } },
        rule("tone", at("shared"), "Be warm."),
        rule("spelling", at("shared", "en-GB"), "Use British spelling."),
      );
      key = await createKey("translate");
      readerKey = await createKey("translate", "glossary:read");
    });
    beforeEach(() => {
      calls = [];
      logged = [];
      provider = (call) => reply(call);
    });
    afterEach(async () => {
      await pin("bookshop", null);
      await setModels(at("bookshop"), null);
    });

    it("translates every locale and keeps the whitespace between and around paragraphs", async () => {
      const content = "  Hello\nthere\n \n\n\tSecond one\r\n\r\nThird \n";
      const { status, answer, record } = await translate({ content, targetLocales: ["fr-fr", "pt-PT"] });
      expect(status, JSON.stringify(answer)).toBe(200);
      expect(Object.keys(answer)).toEqual(["requestId", "status", "results", "usage"]);
      expect(answer.status).toBe("success");
      expect(locale(answer, "fr-FR")).toEqual({
        status: "success",
        content: "  fr-FR: Hello\nthere\n \n\n\tfr-FR: Second one\r\n\r\nfr-FR: Third \n",
        modelsUsed: ["alpha"],
        warnings: [],
        errors: [],
        usage: {
          calls: 1,
          inputTokens: 100,
          cachedInputTokens: 0,
          outputTokens: 10,
          reasoningTokens: 0,
          complete: true,
          estimatedCostUsd: 0.00012,
        },
        cache: { hits: 0, misses: 3, bypassed: 0 },
      });
      expect(answer.usage).toMatchObject({ calls: 2, inputTokens: 200, complete: true, estimatedCostUsd: 0.00024 });
      expect(record.serviceAccountId).toEqual(expect.any(String));
      expect(record.translation).toEqual({
        project: "bookshop",
        source: "default",
        release: 1,
        format: "text",
        sourceLanguage: "en",
        segments: 3,
        characters: content.length,
        status: "success",
        locales: { "fr-FR": [], "pt-PT": [] },
        models: ["alpha"],
        usage: answer.usage,
        providerErrors: {},
      });
      const fresh = await translate({ content, targetLocales: ["fr-FR"], cache: "bypass" });
      expect(locale(fresh.answer, "fr-FR").cache).toEqual({ hits: 0, misses: 0, bypassed: 3 });
    });

    it("answers 200 with the locale that worked when the other fails, counting every retry", async () => {
      provider = (call) => {
        if (call.target === "pt-PT") throw http(503);
        return reply(call);
      };
      const { status, answer, record } = await translate({ content: "Hello", targetLocales: ["fr-FR", "pt-PT"] });
      expect(status).toBe(200);
      expect(answer).toMatchObject({ status: "partial" });
      expect(answer).not.toHaveProperty("code");
      expect(locale(answer, "fr-FR")).toMatchObject({
        status: "success",
        content: "fr-FR: Hello",
        usage: { estimatedCostUsd: 0.00012 },
      });
      const failed = locale(answer, "pt-PT");
      expect(failed).toMatchObject({ status: "failed", modelsUsed: [], errors: [{ code: "PROVIDER_ERROR", segment: "1" }] });
      expect(failed).not.toHaveProperty("content");
      expect(failed.usage).toMatchObject({ calls: 3, complete: false });
      expect(answer.usage).toMatchObject({ calls: 4, inputTokens: 100, complete: false });
      expect(answer.usage).not.toHaveProperty("estimatedCostUsd");
      expect(record.translation).toMatchObject({
        status: "partial",
        locales: { "fr-FR": [], "pt-PT": ["PROVIDER_ERROR"] },
        providerErrors: { http_503: 3 },
      });
    });

    it("keeps a paragraph that missed the glossary in its original text, and shows entries only to glossary readers", async () => {
      provider = (call) => reply(call, (text) => (text.includes("Basket") ? "Votre sac" : `fr: ${text}`));
      const request = { content: "Your Basket\n\nHello", targetLocales: ["fr-FR"] };
      const blind = await translate(request);
      expect(blind.status).toBe(200);
      expect(locale(blind.answer, "fr-FR")).toMatchObject({ status: "partial", content: "Your Basket\n\nfr: Hello" });
      expect(locale(blind.answer, "fr-FR").errors).toEqual([
        { code: "GLOSSARY_MISMATCH", message: "The translation doesn't follow the glossary", segment: "1" },
      ]);
      expect(blind.text).not.toContain("Panier");
      expect(blind.record.translation).toMatchObject({ locales: { "fr-FR": ["GLOSSARY_MISMATCH"] }, usage: { calls: 3 } });

      const reading = await translate(request, { as: readerKey });
      expect(locale(reading.answer, "fr-FR").errors).toMatchObject([
        { code: "GLOSSARY_MISMATCH", segment: "1", details: ['"Basket" must be translated as "Panier"'] },
      ]);
    });

    it("counts a missed entry that only warns as translated, and shows it only to glossary readers", async () => {
      provider = (call) => reply(call, () => "Vos favoris");
      const request = { content: "Your Wishlist", targetLocales: ["fr-FR"] };
      const blind = await translate(request);
      expect(blind.answer.status).toBe("success");
      expect(locale(blind.answer, "fr-FR")).toMatchObject({
        status: "success",
        content: "Vos favoris",
        errors: [],
        usage: { calls: 1 },
      });
      expect(locale(blind.answer, "fr-FR").warnings).toEqual([
        { code: "GLOSSARY_MISMATCH", message: "The translation doesn't follow the glossary", segment: "1" },
      ]);
      expect(blind.text).not.toContain("souhaits");
      const reading = await translate(request, { as: readerKey });
      expect(locale(reading.answer, "fr-FR").warnings[0]?.details?.join()).toContain("Liste de souhaits");
    });

    it("uses one release for the whole request, whatever is published meanwhile, and follows a pin", async () => {
      let published = false;
      provider = async (call) => {
        if (published) return reply(call, () => "Votre Panier");
        published = true;
        await publish(term("basket-fr", at("bookshop", "fr-FR"), "Basket", "Caddie"));
        return reply(call, () => "Votre sac");
      };
      const during = await translate({ content: "Your Basket", targetLocales: ["fr-FR"] });
      expect(calls.map((c) => c.system.includes("- Basket -> Panier"))).toEqual([true, true]);
      expect(during.answer).toMatchObject({ status: "success", usage: { calls: 2 } });
      expect(during.record.translation).toMatchObject({ release: 1 });

      provider = (call) => reply(call, () => "Votre Caddie");
      const latest = await translate({ content: "Your Basket", targetLocales: ["fr-FR"] });
      expect(latest.answer.status).toBe("success");
      expect(latest.record.translation).toMatchObject({ release: 2 });

      await pin("bookshop", 1);
      provider = (call) => reply(call, () => "Votre Panier");
      const pinned = await translate({ content: "Your Basket", targetLocales: ["fr-FR"] });
      expect(calls.at(-1)?.system).toContain("- Basket -> Panier");
      expect(pinned.answer.status).toBe("success");
      expect(pinned.record.translation).toMatchObject({ release: 1 });
    });

    it("leaves preferred translations out for a text in another language, but not the rest of the glossary", async () => {
      await pin("bookshop", 1);
      const content = "Il tuo Basket da Bookshop";
      const other = await translate({ content, sourceLocale: "it-IT", targetLocales: ["fr-FR"] });
      expect(other.answer.status).toBe("success");
      expect(locale(other.answer, "fr-FR").warnings).toEqual([]);
      expect(calls[0]?.system).not.toContain("Panier");
      expect(calls[0]?.system).toContain("- Bookshop");
      expect(calls[0]?.system).toContain("Be warm.");
      expect(other.record.translation).toMatchObject({ sourceLanguage: "it" });

      // The region makes no difference.
      provider = (call) => reply(call, () => "Votre Panier chez Bookshop");
      await translate({ content, sourceLocale: "en-US", targetLocales: ["fr-FR"] });
      expect(calls.at(-1)?.system).toContain("- Basket -> Panier");
      // Guides is written in German, so the project's English preferred translations never reach it.
      await translate({ content, source: "guides", sourceLocale: "en-GB", targetLocales: ["fr-FR"] });
      expect(calls.at(-1)?.system).not.toContain("Panier");
    });

    it("translates into the locales the project and the source are written in, with their rules", async () => {
      const intoEnglish = await translate({ content: "Bonjour", sourceLocale: "fr-FR", targetLocales: ["en-GB"] });
      expect(intoEnglish.answer.status, JSON.stringify(intoEnglish.answer)).toBe("success");
      expect(locale(intoEnglish.answer, "en-GB").warnings).toEqual([]);
      expect(calls[0]?.system).toContain("Use British spelling.");
      expect(calls[0]?.system).toContain("Be warm.");

      const guides = await translate({ content: "Hello", source: "guides", sourceLocale: "en-GB", targetLocales: ["de-DE"] });
      expect(locale(guides.answer, "de-DE")).toMatchObject({ status: "success", warnings: [] });
      expect(calls.at(-1)?.system).toContain("Be warm.");
      const elsewhere = await translate({ content: "Hello", source: "default", targetLocales: ["de-DE"] });
      expect(elsewhere.answer.code).toBe("TARGET_NOT_AVAILABLE");
    });

    it("warns when the release in use has no glossary for a locale", async () => {
      await publish(project("bookclub", ["fr-FR"]));
      await publish(project("bookclub", ["fr-FR", "es-ES"]));
      await pin("bookclub", 1);
      const { answer, record } = await translate({ project: "bookclub", content: "Hello", targetLocales: ["fr-FR", "es-ES"] });
      expect(answer.status).toBe("success");
      expect(locale(answer, "fr-FR").warnings).toEqual([]);
      expect(locale(answer, "es-ES").warnings).toMatchObject([
        { code: "NO_GLOSSARY", message: expect.stringContaining("Release 1") as string },
      ]);
      expect(record.translation?.locales).toEqual({ "fr-FR": [], "es-ES": ["NO_GLOSSARY"] });

      await db.batch([{ sql: "DELETE FROM releases WHERE project = 'bookclub'" }, { sql: "UPDATE source_delivery SET pin = NULL" }]);
      const none = await translate({ project: "bookclub", content: "Hello", targetLocales: ["fr-FR"] });
      expect(locale(none.answer, "fr-FR").warnings).toMatchObject([
        { code: "NO_GLOSSARY", message: expect.stringContaining("no release yet") as string },
      ]);
      expect(none.record.translation).toMatchObject({ release: null });
    });

    it("judges a text by the language its release was published for, and by today's for a release that doesn't say", async () => {
      const written = (sourceLocale: string) => project("moving", ["fr-FR"], { sourceLocale });
      await publish(written("en-GB"), term("tea", at("moving", "fr-FR"), "Tea", "Infusion"));
      const { releases } = await publish(written("it-IT"));
      expect(releases.filter((r) => r.project === "moving").map((r) => r.locales)).toEqual([["fr-FR"], []]);
      const request = { project: "moving", content: "Tea", sourceLocale: "en-GB", targetLocales: ["fr-FR"] };
      provider = (call) => reply(call, () => "Infusion");
      await translate(request);
      expect(calls.at(-1)?.system).not.toContain("Infusion");
      await translate({ ...request, sourceLocale: "it-IT" });
      expect(calls.at(-1)?.system).toContain("- Tea -> Infusion");
      await pin("moving", 1);
      await translate(request);
      expect(calls.at(-1)?.system).toContain("- Tea -> Infusion");

      const older = build({
        snapshots: { put: snapshots.put, get: async (k) => (k.endsWith(".default.json") ? null : snapshots.get(k)) },
      });
      await translate(request, { on: older });
      expect(calls.at(-1)?.system).not.toContain("Infusion");
      const intoItalian = await translate({ ...request, targetLocales: ["it-IT"] }, { on: older });
      expect(locale(intoItalian.answer, "it-IT").warnings).toMatchObject([{ code: "NO_GLOSSARY" }]);
    });

    it("applies preferred translations when nothing says what language they were written for", async () => {
      const old = project("older", ["fr-FR"]);
      await publish(old, term("tea3", at("older", "fr-FR"), "Tea", "Infusion"));
      const { sourceLocale: _unset, ...value } = old.value;
      const entity = JSON.stringify({ kind: "project", value });
      await db.batch([{ sql: "UPDATE entities SET entity = ? WHERE ref = 'project:older'", params: [entity] }]);
      await publish({ kind: "readme", value: { scope: at("older"), body: "A new release" } });
      const request = { project: "older", content: "Tea", targetLocales: ["fr-FR"] };
      expect((await translate(request)).answer.code).toBe("SOURCE_LOCALE_REQUIRED");
      provider = (call) => reply(call, () => "Infusion");
      await translate({ ...request, sourceLocale: "it-IT" });
      expect(calls.at(-1)?.system).toContain("- Tea -> Infusion");
    });

    it("sends each call only what its own paragraphs need", async () => {
      await pin("bookshop", 1);
      const long = "word ".repeat(2000).trim();
      provider = (call) => reply(call, (text) => (text.includes("{{") ? "Liste de souhaits {{name}}" : "Panier"));
      const content = `Basket ${long}\n\nWishlist {{name}} ${long}`;
      const { answer } = await translate({ content, targetLocales: ["fr-FR"] });
      expect(answer.status, JSON.stringify(locale(answer, "fr-FR").errors)).toBe("success");
      const parts = ["- Basket -> Panier", "- Wishlist -> Liste de souhaits", "[placeholders]", "Be warm."];
      expect(calls.map((c) => parts.map((part) => c.system.includes(part)))).toEqual([
        [true, false, false, true],
        [false, true, true, true],
      ]);
    });

    it("refuses a paragraph for the rules it needs itself, not for those of the whole text", async () => {
      const when = (word: string): Entity => ({
        kind: "rule",
        value: {
          id: `heavy-${word}`,
          ruleId: `heavy-${word}`,
          scope: at("heavy"),
          category: word,
          instruction: `${word} `.repeat(4000),
          send: "contains",
          terms: [word],
          pattern: "",
        },
      });
      await publish(project("heavy", ["fr-FR"]), when("Alpha"), when("Gamma"));
      const request = { project: "heavy", targetLocales: ["fr-FR"] };
      const { answer } = await translate({ ...request, content: "Alpha\n\nGamma" });
      expect(answer).toMatchObject({ status: "success", usage: { calls: 2 } });
      calls = [];
      const both = await translate({ ...request, content: "Alpha, the longest paragraph here\n\nAlpha Gamma" });
      expect(both).toMatchObject({ status: 413, answer: { code: "SEGMENT_TOO_LARGE" } });
      expect(both.answer.error).toContain("Paragraph 2");
      expect(calls).toEqual([]);
    });

    it("falls back to the next model, and says which one translated", async () => {
      await setModels(at("bookshop"), { chain: ["alpha", "beta"], maxTokens: 1024, firstTokenTimeoutMs: 5000 });
      provider = (call) => {
        if (call.model === "alpha") throw new PermanentProviderError(PROVIDER_WORDS, { cause: new ModelUnavailableError("alpha") });
        return reply(call);
      };
      const { answer, record } = await translate({ content: "Hello", targetLocales: ["fr-FR"] });
      expect(calls.map((c) => c.model)).toEqual(["alpha", "beta"]);
      expect(calls[0]?.limits).toEqual({ maxTokens: 1024, timeoutMs: 600_000, firstTokenTimeoutMs: 5000 });
      expect(locale(answer, "fr-FR")).toMatchObject({ status: "success", modelsUsed: ["beta"], usage: { calls: 2, complete: false } });
      expect(record.translation).toMatchObject({ models: ["alpha", "beta"], providerErrors: { other: 1 } });
    });

    it("gives a model its limits: PolyStella's default, within what the deployment allows", async () => {
      await translate({ content: "Hello", targetLocales: ["fr-FR"] });
      expect(calls.at(-1)?.limits).toEqual({ maxTokens: 8192, timeoutMs: 600_000 });
      const limits = { maxTokens: 2000, timeoutMs: 9000, idleTimeoutMs: 4000 };
      await translate({ content: "Hello", targetLocales: ["fr-FR"] }, { on: build({ models: { ...MODELS, limits } }) });
      expect(calls.at(-1)?.limits).toEqual(limits);
    });

    it("answers 500 with every locale's errors when the provider fails completely", async () => {
      provider = () => {
        throw http(500);
      };
      const { status, answer, record } = await translate({ content: "Hello", targetLocales: ["fr-FR", "pt-PT"] });
      expect(status).toBe(500);
      expect(answer).toMatchObject({ status: "failed", code: "TRANSLATION_FAILED", error: expect.any(String) as string });
      for (const tag of ["fr-FR", "pt-PT"]) {
        expect(locale(answer, tag)).toMatchObject({ status: "failed", errors: [{ code: "PROVIDER_ERROR" }], usage: { calls: 3 } });
        expect(locale(answer, tag)).not.toHaveProperty("content");
      }
      expect(answer.usage).toMatchObject({ calls: 6, complete: false });
      expect(record).toMatchObject({ status: 500, translation: { status: "failed", providerErrors: { http_500: 6 } } });
      expect(record).not.toHaveProperty("error");
    });

    it("answers 413 when the length of the translation is all that went wrong", async () => {
      provider = (call) => {
        call.report({ inputTokens: 100, outputTokens: 8192 });
        throw new OutputExhaustedError({ modelId: call.model });
      };
      const { status, answer, record } = await translate({ content: "Hello", targetLocales: ["fr-FR"] });
      expect(status).toBe(413);
      expect(answer).toMatchObject({ code: "OUTPUT_TOO_LONG", usage: { calls: 1, outputTokens: 8192, complete: true } });
      expect(record.translation).toMatchObject({ providerErrors: { output_limit: 1 } });
    });

    it("keeps the paragraphs that worked when the provider refuses another for good, without asking it twice", async () => {
      const long = "word ".repeat(2000).trim();
      provider = (call) => {
        if (call.prompt.includes("BAD")) throw new PermanentProviderError(http(422).message);
        return reply(call, (text) => `fr ${text.length}`);
      };
      const { status, answer, record } = await translate({ content: `${long}\n\nBAD ${long}`, targetLocales: ["fr-FR"] });
      expect(status).toBe(200);
      expect(locale(answer, "fr-FR")).toMatchObject({
        status: "partial",
        content: `fr ${long.length}\n\nBAD ${long}`,
        errors: [{ code: "PROVIDER_ERROR", segment: "2" }],
        usage: { calls: 2, complete: false },
      });
      expect(record.translation).toMatchObject({ providerErrors: { http_422: 1 } });
    });

    it("leaves the estimate out when a model has no price, and says when a provider reports no tokens", async () => {
      await setModels(at("bookshop"), { chain: ["gamma"] });
      const unpriced = await translate({ content: "Hello", targetLocales: ["fr-FR"] });
      expect(unpriced.answer.usage).toMatchObject({ calls: 1, inputTokens: 100, complete: true });
      expect(unpriced.answer.usage).not.toHaveProperty("estimatedCostUsd");

      await setModels(at("bookshop"), null);
      provider = (call) => reply({ ...call, report: () => undefined });
      const unreported = await translate({ content: "Hello", targetLocales: ["fr-FR"] });
      expect(unreported.answer).toMatchObject({ status: "success", usage: { calls: 1, inputTokens: 0, complete: false } });
      expect(unreported.answer.usage).not.toHaveProperty("estimatedCostUsd");
      expect(unreported.record.translation?.usage).toEqual(unreported.answer.usage);
    });

    it("sends at most four calls at once, over all locales and retries", async () => {
      let [running, most] = [0, 0];
      const failedOnce = new Set<string>();
      provider = async (call) => {
        running += 1;
        most = Math.max(most, running);
        await wait(5);
        running -= 1;
        if (call.segments[0]?.[0] === "1" && !failedOnce.has(call.target)) {
          failedOnce.add(call.target);
          throw http(429);
        }
        return reply(call, (text) => `ok ${text.length}`);
      };
      const paragraph = "word ".repeat(2000).trim();
      const content = [paragraph, paragraph, paragraph].join("\n\n");
      const { answer, record } = await translate({ project: "busy", content, targetLocales: NORDIC });
      expect(answer.status).toBe("success");
      expect(most).toBe(4);
      expect(calls).toHaveLength(24);
      expect(answer.usage).toMatchObject({ calls: 24, complete: false });
      expect(record.translation).toMatchObject({ providerErrors: { http_429: 6 } });
    });

    it("stops when the caller leaves: calls that were sent count, calls still waiting don't", async () => {
      const caller = new AbortController();
      provider = async (call) => {
        if (calls.length === 4) setTimeout(() => caller.abort(), 1);
        await new Promise((_done, fail) => call.signal?.addEventListener("abort", () => fail(new Error(PROVIDER_WORDS))));
        return "";
      };
      const request = { project: "busy", content: "Hello", targetLocales: NORDIC };
      const { status, answer, record } = await translate(request, { signal: caller.signal });
      expect(status).toBe(499);
      expect(answer).toEqual({ error: "The caller cancelled the request", code: "CANCELLED", requestId: answer.requestId });
      await wait(20);
      expect(calls).toHaveLength(4);
      expect(record.translation).toMatchObject({
        status: "cancelled",
        locales: {},
        usage: { calls: 4, complete: false },
        providerErrors: {},
      });
      expect(record).not.toHaveProperty("error");

      calls = [];
      const gone = await translate(request, { signal: AbortSignal.abort() });
      expect(gone).toMatchObject({ status: 499, record: { translation: { status: "cancelled", usage: { calls: 0, complete: true } } } });
      expect(calls).toEqual([]);
    });

    it("tells the model which placeholder it lost, and gives up with a message that doesn't name it", async () => {
      provider = (call) => reply(call, (text) => (call.number === 1 ? "Bonjour" : `fr: ${text}`));
      const request = { content: "Hello {{firstName}}", targetLocales: ["fr-FR"] };
      const { answer } = await translate(request);
      expect(calls).toHaveLength(2);
      expect(calls[0]?.system).toContain("[placeholders]");
      expect(calls[1]?.system).toContain("missing {{firstName}}");
      expect(locale(answer, "fr-FR").content).toBe("fr: Hello {{firstName}}");

      provider = (call) => reply(call, () => "Bonjour {{other}}");
      const failed = await translate(request);
      expect(failed.status).toBe(500);
      expect(locale(failed.answer, "fr-FR").errors).toMatchObject([{ code: "PLACEHOLDER_MISMATCH", segment: "1" }]);
      expect(failed.text).not.toContain("firstName");
      expect(calls.at(-1)?.system).toContain("{{other}} is not in the source");
    });

    it("discards a reply with a marker line of its own instead of losing the text after it", async () => {
      provider = (call) => reply(call, (text) => (call.number === 1 ? `${text}\n@@note@@\nlost` : text));
      const { answer } = await translate({ content: "Hello\n\nWorld", targetLocales: ["fr-FR"] });
      expect(locale(answer, "fr-FR")).toMatchObject({
        status: "success",
        content: "Hello\n\nWorld",
        usage: { calls: 2, complete: true },
      });

      provider = (call) => reply(call, (text) => `${text}\n@@1@@\nagain`);
      const failed = await translate({ content: "Hello", targetLocales: ["fr-FR"] });
      expect(locale(failed.answer, "fr-FR").errors).toMatchObject([{ code: "INCOMPLETE_REPLY" }]);
      expect(failed.record.translation).toMatchObject({ providerErrors: { incomplete_reply: 3 } });
    });

    it("refuses what it can't translate before any call, with a code and the request's id", async () => {
      const text = { content: "Hello", targetLocales: ["fr-FR"] };
      const long = { ...text, content: `Hello\n\n${"long ".repeat(8000)}` };
      const cases: [string | Record<string, unknown>, number, string][] = [
        ["{", 400, "INVALID_REQUEST"],
        ["[]", 400, "INVALID_REQUEST"],
        [{ ...text, targetLocales: [] }, 400, "INVALID_REQUEST"],
        [{ ...text, tone: "warm" }, 400, "UNKNOWN_OPTION"],
        [{ ...text, targetLocales: ["en-GB"] }, 400, "SAME_LOCALE"],
        [{ ...text, content: "\n\n" }, 400, "NOTHING_TO_TRANSLATE"],
        [{ ...text, content: "See:\n@@ -1,3 +1,3 @@\nHello" }, 400, "INVALID_CONTENT"],
        [{ ...text, content: "Hello\n\n  @@1@@\nWorld" }, 400, "INVALID_CONTENT"],
        [{ ...text, content: "\uFEFF@@1@@\nWorld" }, 400, "INVALID_CONTENT"],
        [{ ...text, format: "markdown" }, 400, "FORMAT_NOT_SUPPORTED"],
        [{ ...text, project: "nowhere" }, 403, "SOURCE_NOT_AVAILABLE"],
        [{ ...text, targetLocales: ["fr-FR", "es-ES"] }, 403, "TARGET_NOT_AVAILABLE"],
        [long, 413, "SEGMENT_TOO_LARGE"],
      ];
      for (const [body, expected, code] of cases) {
        const { status, answer, record } = await translate(body);
        expect([status, answer.code], JSON.stringify(answer)).toEqual([expected, code]);
        expect(answer).toEqual({ error: expect.any(String) as string, code, requestId: answer.requestId });
        expect(record.translation).toEqual({ code });
      }
      expect((await translate(long)).answer.error).toContain("Paragraph 2");
      expect(calls).toEqual([]);
    });

    it("checks the credential first, then answers 501 while translation is off, and still serves glossaries", async () => {
      const off = build({ translator: undefined });
      expect(await translate({ content: "Hello", targetLocales: ["fr-FR"] }, { on: off })).toMatchObject({
        status: 501,
        answer: { code: "TRANSLATION_OFF" },
        record: { translation: { code: "TRANSLATION_OFF" } },
      });
      const wrong = await translate("{", { on: off, as: `cst_${"b".repeat(43)}` });
      expect(wrong.status).toBe(401);
      expect(wrong.record).not.toHaveProperty("translation");
      const bundle = new Request(`${ORIGIN}/glossaries/bookshop/default.json`, { headers: { authorization: `Bearer ${readerKey}` } });
      expect((await off.fetch(bundle)).status).toBe(200);
      expect(() => build({ models: undefined })).toThrow("translator needs models");
    });

    it("refuses the whole request when stored model settings or the published glossary don't work", async () => {
      const request = { content: "Hello", targetLocales: ["fr-FR", "pt-PT"] };
      await setModels(at("bookshop", "pt-PT"), { chain: ["beta"] });
      const fewer = await translate(request, { on: build({ models: { available: [{ id: "alpha" }] } }) });
      expect(fewer).toMatchObject({ status: 500, answer: { code: "MODEL_SETTINGS_INVALID" } });
      expect(fewer.answer.error).toContain("pt-PT");
      expect(fewer.record.error).toContain('Model "beta"');
      await setModels(at("bookshop", "pt-PT"), null);

      const noKey = build({
        translator: () => {
          throw new TypeError(`no key ${PROVIDER_WORDS}`);
        },
      });
      const unmade = await translate(request, { on: noKey });
      expect(unmade).toMatchObject({ status: 500, answer: { code: "MODEL_SETTINGS_INVALID" } });
      expect(unmade.record.error).toContain('translator threw TypeError for model "alpha"');

      const stores: [SnapshotStore["get"], string][] = [
        [async () => null, "has no stored file"],
        [async () => "{ Basket", "isn't a valid glossary"],
        [async () => JSON.stringify({ locales: { "fr-FR": { Basket: 1 } } }), "isn't a valid glossary"],
        [() => Promise.reject(new Error("bucket is down")), "bucket is down"],
      ];
      for (const [get, reason] of stores) {
        const broken = await translate(request, { on: build({ snapshots: { put: snapshots.put, get } }) });
        expect(broken).toMatchObject({ status: 500, answer: { code: "GLOSSARY_UNAVAILABLE" } });
        expect(broken.record.error).toContain(reason);
        expect(broken.record.translation).toEqual({ code: "GLOSSARY_UNAVAILABLE" });
      }
      expect(calls).toEqual([]);
    });

    it("cuts no release for an upgrade or an unrelated publish, and one that moves no locale for what only translations use", async () => {
      const calm = async () => {
        const state = (await (await app.fetch(new Request(`${ORIGIN}/api/state`))).json()) as ConstellationState;
        return state.releases.filter((r) => r.project === "calm").map((r) => r.locales);
      };
      const bundle = async () => {
        const headers = { authorization: `Bearer ${readerKey}` };
        return (await (await app.fetch(new Request(`${ORIGIN}/glossaries/calm/default.json`, { headers }))).json()) as { locales: unknown };
      };
      await publish(project("calm", ["fr-FR"]), term("calm-fr", at("calm", "fr-FR"), "Tea", "Infusion"));
      const before = await bundle();
      // As after an upgrade: the release in use has no second file yet.
      app = build({ snapshots: { put: snapshots.put, get: async (k) => (k.endsWith(".default.json") ? null : snapshots.get(k)) } });
      await publish(term("calm-other", at("bookshop", "pt-PT"), "Shelf", "Estante"));
      expect(await calm()).toEqual([["fr-FR"]]);

      app = build();
      await publish(rule("oxford", at("shared", "en-GB"), "Use Oxford spelling."));
      expect(await calm()).toEqual([["fr-FR"], []]);
      expect((await bundle()).locales).toEqual(before.locales);
      await translate({ project: "calm", content: "Bonjour", sourceLocale: "fr-FR", targetLocales: ["en-GB"] });
      expect(calls.at(-1)?.system).toContain("Use Oxford spelling.");
    });
  });
}
