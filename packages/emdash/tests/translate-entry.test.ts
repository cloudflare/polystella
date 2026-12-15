import type { FieldSchemaInfo, PluginContentItem, RouteContext } from "emdash";
import { describe, expect, it, vi } from "vitest";

import { AI_TRANSLATIONS_COLLECTION } from "../src/ai-translations.js";
import {
  MAX_CHECK_BLOCKS,
  POLYSTELLA_API_BASE,
  MAX_SYNC_TRANSLATE_PARTS,
  type AgentTranslateEntryResponse,
  type TranslateEntryResponse,
} from "../src/contracts.js";
import { MCP_TOOLS } from "../src/mcp-tools.js";
import { createOpenApiDocument } from "../src/openapi.js";
import { outputs } from "../src/operations.js";
import { createPluginRoutes, type ContentWriteRuntime } from "../src/server/routes/routes.js";
import { context, createKv, createStorage, dependencies, options, route } from "./route-fixtures.js";

interface StoredEntry {
  id: string;
  slug: string | null;
  status: "draft" | "published" | "scheduled";
  locale: string;
  data: Record<string, unknown>;
  rev: string;
  draftData?: Record<string, unknown> | undefined;
  seo?: { title: string | null; description: string | null; image: string | null; canonical: string | null; noIndex: boolean } | undefined;
}

const textBlock = (key: string, text: string) => ({
  _type: "block",
  _key: key,
  style: "normal",
  children: [{ _type: "span", _key: `${key}-s`, text, marks: [] }],
  markDefs: [],
});

const field = (slug: string, type: FieldSchemaInfo["type"], translatable = true): FieldSchemaInfo => ({
  slug,
  label: slug,
  type,
  required: false,
  unique: false,
  searchable: false,
  indexed: false,
  translatable,
  sortOrder: 0,
});

function echoTranslator(handler?: (model: string, input: { messages?: Array<{ role: string; content: string }> }) => Promise<unknown>) {
  return vi.fn(async (model: string, rawInput: unknown) => {
    const input = rawInput as { messages?: Array<{ role: string; content: string }> };
    if (handler !== undefined) return handler(model, input);
    const user = input.messages?.find((message) => message.role === "user")?.content ?? "";
    const translated = user.replace(/@@([^@]+)@@\n([^\n]*)/g, (_match, id: string, text: string) => `@@${id}@@\nFR:${text}`);
    return { response: translated, usage: { prompt_tokens: 10, completion_tokens: 12 } };
  });
}

function harness(
  config: {
    entries?: StoredEntry[];
    policyFields?: string[];
    schemaFields?: FieldSchemaInfo[];
    hasSeo?: boolean;
    localeAliases?: Record<string, string>;
    aiRun?: ReturnType<typeof echoTranslator>;
    syncTranslateTimeoutMs?: number;
    onCreate?: (body: Parameters<ContentWriteRuntime["handleContentCreate"]>[1]) => ReturnType<ContentWriteRuntime["handleContentCreate"]>;
    onUpdate?: (
      id: string,
      body: Parameters<ContentWriteRuntime["handleContentUpdate"]>[2],
    ) => ReturnType<ContentWriteRuntime["handleContentUpdate"]>;
    onPublish?: (id: string) => ReturnType<ContentWriteRuntime["handleContentPublish"]>;
    failAiFlagStorage?: boolean;
  } = {},
) {
  const entries = new Map<string, StoredEntry>();
  for (const entry of config.entries ?? []) entries.set(entry.id, { ...entry, data: structuredClone(entry.data) });
  const kv = createKv();
  const batch = { jobs: createStorage(), results: createStorage() };
  const aiStorage = createStorage();
  const aiRun = config.aiRun ?? echoTranslator();

  const createdCalls: Array<Parameters<ContentWriteRuntime["handleContentCreate"]>[1]> = [];
  const updatedCalls: Array<{ id: string; body: Parameters<ContentWriteRuntime["handleContentUpdate"]>[2] }> = [];
  const publishedCalls: Array<{ id: string; options: Parameters<ContentWriteRuntime["handleContentPublish"]>[2] }> = [];
  let createdSeq = 0;

  const writeRuntime: ContentWriteRuntime = {
    async handleContentGet(_collection, id) {
      const entry = entries.get(id);
      if (entry === undefined) return { success: false, error: { code: "NOT_FOUND", message: "not found" } };
      return {
        success: true,
        data: {
          item: {
            id: entry.id,
            slug: entry.slug,
            status: entry.status,
            locale: entry.locale,
            data: structuredClone(entry.draftData ?? entry.data),
          },
          _rev: entry.rev,
        },
      };
    },
    async handleContentCreate(_collection, body) {
      createdCalls.push(body);
      if (config.onCreate !== undefined) return config.onCreate(body);
      const duplicate = [...entries.values()].find((entry) => entry.locale.toLowerCase() === body.locale.toLowerCase());
      if (duplicate !== undefined) {
        return { success: false, error: { code: "CONFLICT", message: `Translation already exists in locale "${body.locale}"` } };
      }
      const id = `created-${++createdSeq}`;
      const stored: StoredEntry = {
        id,
        slug: body.slug,
        status: "draft",
        locale: body.locale,
        data: structuredClone(body.data),
        rev: "rev-1",
      };
      entries.set(id, stored);
      return {
        success: true,
        data: {
          item: { id, slug: stored.slug, status: stored.status, locale: stored.locale, data: structuredClone(stored.data) },
          _rev: stored.rev,
        },
      };
    },
    async handleContentUpdate(_collection, id, body) {
      updatedCalls.push({ id, body });
      if (config.onUpdate !== undefined) return config.onUpdate(id, body);
      const entry = entries.get(id);
      if (entry === undefined) return { success: false, error: { code: "NOT_FOUND", message: "not found" } };
      if (entry.rev !== body._rev) return { success: false, error: { code: "CONFLICT", message: "Revision mismatch" } };
      entry.data = { ...entry.data, ...structuredClone(body.data) };
      entry.draftData = undefined;
      entry.rev = `${entry.rev}-next`;
      return {
        success: true,
        data: {
          item: { id: entry.id, slug: entry.slug, status: entry.status, locale: entry.locale, data: structuredClone(entry.data) },
          _rev: entry.rev,
        },
        saved: { rev: entry.rev },
      };
    },
    async handleContentPublish(_collection, id, publishOptions) {
      publishedCalls.push({ id, options: publishOptions });
      if (config.onPublish !== undefined) return config.onPublish(id);
      const entry = entries.get(id);
      if (entry === undefined) return { success: false, error: { code: "NOT_FOUND", message: "not found" } };
      if (publishOptions?._rev !== undefined && entry.rev !== publishOptions._rev) {
        return { success: false, error: { code: "CONFLICT", message: "Revision mismatch" } };
      }
      entry.status = "published";
      return { success: true };
    },
  };

  const routes = createPluginRoutes(
    { ...options(), blockFields: { hero: ["headline"] } },
    {
      ...dependencies({ AI: { run: aiRun } }),
      localeAliases: config.localeAliases === undefined ? undefined : () => config.localeAliases ?? {},
      withContentRuntime: (run) => run(writeRuntime),
      ...(config.syncTranslateTimeoutMs === undefined ? {} : { syncTranslateTimeoutMs: config.syncTranslateTimeoutMs }),
    },
  );

  const schemaFields = config.schemaFields ?? [
    field("title", "string"),
    field("summary", "text"),
    field("body", "portableText"),
    field("layout", "blocks"),
    field("sku", "string", false),
  ];

  async function enable(fields = config.policyFields ?? ["title", "summary", "body", "layout"]) {
    await kv.set("settings:collectionPolicies", { posts: { fields } });
  }

  async function allowAgentUpdates(allowed = true) {
    await kv.set("settings:translation", { agentsMayUpdateExisting: allowed });
  }

  function makeContext(input: unknown, userId = "user-1", signal?: AbortSignal): RouteContext {
    const base = context(input, kv, batch, userId);
    base.request = new Request("https://example.com", { method: "POST", ...(signal === undefined ? {} : { signal }) });
    base.storage[AI_TRANSLATIONS_COLLECTION] = config.failAiFlagStorage
      ? { ...aiStorage, put: async () => Promise.reject(new Error("storage down")) }
      : aiStorage;
    base.schema = {
      listCollections: async () => [],
      getCollection: async (slug) =>
        slug === "posts"
          ? {
              slug: "posts",
              label: "Posts",
              labelSingular: "Post",
              description: null,
              supports: [],
              hasSeo: config.hasSeo ?? true,
              titleField: "title",
              dateField: null,
              urlPattern: null,
              routable: true,
              hidden: false,
              fields: schemaFields,
            }
          : null,
    };
    base.content = {
      get: async (_collection, id): Promise<PluginContentItem | null> => {
        const entry = entries.get(id);
        if (entry === undefined) return null;
        return {
          id: entry.id,
          type: "posts",
          slug: entry.slug,
          status: entry.status,
          data: structuredClone(entry.data),
          createdAt: "2026-09-01T00:00:00.000Z",
          updatedAt: "2026-09-02T00:00:00.000Z",
          locale: entry.locale,
          publishedAt: null,
          scheduledAt: null,
          draftRevisionId: entry.draftData === undefined ? null : `draft-${entry.id}`,
          ...(entry.seo === undefined ? {} : { seo: entry.seo }),
        };
      },
      getRevision: async (_collection, id) => {
        const entry = entries.get(id);
        if (entry?.draftData === undefined) return null;
        return {
          id: `draft-${entry.id}`,
          collection: "posts",
          entryId: entry.id,
          data: structuredClone(entry.draftData),
          createdAt: "2026-09-02T00:00:00.000Z",
          authorId: null,
        };
      },
      getTranslations: async (_collection, id) => ({
        translationGroup: id,
        translations: [...entries.values()].map((entry) => ({
          id: entry.id,
          locale: entry.locale,
          slug: entry.slug,
          status: entry.status,
          updatedAt: "2026-09-02T00:00:00.000Z",
        })),
      }),
      list: async () => ({ items: [], hasMore: false }),
    };
    return base;
  }

  const callRest = (input: unknown, userId?: string, signal?: AbortSignal) =>
    route(routes, "translate-entry").handler(makeContext(input, userId, signal)) as Promise<TranslateEntryResponse>;

  const callAgent = (input: unknown, userId?: string, signal?: AbortSignal) =>
    route(routes, "agent/translate-entry").handler(makeContext(input, userId, signal)) as Promise<AgentTranslateEntryResponse>;

  return { entries, kv, aiStorage, aiRun, createdCalls, updatedCalls, publishedCalls, enable, allowAgentUpdates, callRest, callAgent };
}

describe("translate-entry (REST)", () => {
  it("creates a missing draft translation, copies unselected fields with a warning, and records the AI flag", async () => {
    const h = harness({
      localeAliases: { "en-US": "en", "fr-FR": "fr" },
      entries: [
        {
          id: "src-1",
          slug: "hello-world",
          status: "published",
          locale: "en",
          data: { title: "Hello", summary: "Keep me", sku: "ABC-1" },
          rev: "rev-src",
        },
      ],
    });
    await h.enable(["title", "summary"]);

    const result = await h.callRest({
      collection: "posts",
      sourceEntryId: "src-1",
      targetLocale: "fr-FR",
      fields: ["title"],
    });

    expect(outputs.translateEntry.parse(result)).toEqual(result);
    expect(result).toMatchObject({
      outcome: "created",
      translation: { id: "created-1", locale: "fr", slug: "hello-world", published: false },
      fieldsWritten: ["title"],
      unlistedBlockTypes: [],
      notice: null,
    });
    expect(result.warnings).toEqual([expect.stringContaining("Unselected fields (summary) were copied untranslated")]);
    expect(h.createdCalls).toEqual([
      {
        data: { title: "FR:Hello", summary: "Keep me", sku: "ABC-1" },
        slug: "hello-world",
        locale: "fr",
        translationOf: "src-1",
        authorId: "user-1",
      },
    ]);
    expect(await h.aiStorage.get("created-1")).toMatchObject({
      collection: "posts",
      entryId: "created-1",
      locale: "fr-FR",
      model: "model-b",
      fieldHashes: { title: expect.any(String) },
    });
  });

  it("bounds source entry ids and picked block keys at 128 characters and validates the target locale", async () => {
    const h = harness({ entries: [source({ body: [textBlock("k1", "Body")] })] });
    await h.enable();
    const request = { collection: "posts", sourceEntryId: "src-1", targetLocale: "fr-FR", fields: ["body"], action: "check" };

    await expect(h.callRest({ ...request, sourceEntryId: "x".repeat(128) })).rejects.toMatchObject({ status: 404 });
    await expect(h.callRest({ ...request, sourceEntryId: "x".repeat(129) })).rejects.toMatchObject({
      status: 400,
      message: "sourceEntryId cannot be longer than 128 characters",
    });
    await expect(h.callRest({ ...request, blocks: { body: ["k".repeat(129)] } })).rejects.toMatchObject({
      status: 400,
      message: "blocks.body keys cannot be longer than 128 characters",
    });
    for (const targetLocale of [`fr${"-abcdefg".repeat(7)}-abcdef`, "fr_FR"]) {
      await expect(h.callRest({ ...request, targetLocale })).rejects.toMatchObject({
        status: 400,
        message: "targetLocale must be a valid EmDash locale",
      });
    }
  });

  it("refuses createDraft when a translation already exists and surfaces duplicate-create races as 409", async () => {
    const existing = harness({
      entries: [
        { id: "src-1", slug: "a", status: "published", locale: "en-US", data: { title: "Hi" }, rev: "r1" },
        { id: "fr-1", slug: "a", status: "draft", locale: "fr-FR", data: { title: "Salut" }, rev: "r2" },
      ],
    });
    await existing.enable();
    await expect(
      existing.callRest({ collection: "posts", sourceEntryId: "src-1", targetLocale: "fr-FR", fields: ["title"] }),
    ).rejects.toMatchObject({ status: 409 });
    expect(existing.aiRun).not.toHaveBeenCalled();

    const raced = harness({
      entries: [{ id: "src-1", slug: "a", status: "published", locale: "en-US", data: { title: "Hi" }, rev: "r1" }],
      onCreate: async () => ({ success: false, error: { code: "CONFLICT", message: "Translation already exists" } }),
    });
    await raced.enable();
    await expect(
      raced.callRest({ collection: "posts", sourceEntryId: "src-1", targetLocale: "fr-FR", fields: ["title"] }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("maps a failed create with an unknown error code to a 500 that keeps the runtime message", async () => {
    const h = harness({
      entries: [{ id: "src-1", slug: "a", status: "published", locale: "en-US", data: { title: "Hi" }, rev: "r1" }],
      onCreate: async () => ({ success: false, error: { code: "WEIRD", message: "boom" } }),
    });
    await h.enable();
    await expect(
      h.callRest({ collection: "posts", sourceEntryId: "src-1", targetLocale: "fr-FR", fields: ["title"] }),
    ).rejects.toMatchObject({ status: 500, message: "boom" });
  });

  it("keeps the saved draft and returns a warning when recording the AI-translated flag fails", async () => {
    const h = harness({
      failAiFlagStorage: true,
      entries: [{ id: "src-1", slug: "a", status: "draft", locale: "en-US", data: { title: "Hi" }, rev: "r1" }],
    });
    await h.enable();
    const result = await h.callRest({ collection: "posts", sourceEntryId: "src-1", targetLocale: "fr-FR", fields: ["title"] });
    expect(result.outcome).toBe("created");
    expect(result.warnings).toContainEqual(expect.stringContaining("could not mark it as AI-translated"));
  });

  it("updates only picked top-level blocks in an existing draft, keeping unpicked and target-only blocks intact", async () => {
    const h = harness({
      entries: [
        {
          id: "src-1",
          slug: "guide",
          status: "published",
          locale: "en-US",
          data: { body: [textBlock("b1", "First"), textBlock("b2", "Second")] },
          rev: "r-src",
        },
        {
          id: "fr-1",
          slug: "guide",
          status: "draft",
          locale: "fr-FR",
          data: { body: [textBlock("b1", "Premier (edited)"), textBlock("local-only", "Note locale"), textBlock("b2", "Ancien")] },
          rev: "rev-42",
        },
      ],
    });
    await h.enable();

    const result = await h.callRest({
      collection: "posts",
      sourceEntryId: "src-1",
      targetLocale: "fr-FR",
      fields: ["body"],
      blocks: { body: ["b2"] },
      action: "updateDraft",
    });

    expect(result).toMatchObject({
      outcome: "updated",
      translation: { id: "fr-1", locale: "fr-FR", slug: "guide", published: false },
      fieldsWritten: ["body"],
    });
    expect(h.updatedCalls).toHaveLength(1);
    expect(h.updatedCalls[0]?.body._rev).toBe("rev-42");
    expect(h.updatedCalls[0]?.body.actor).toEqual({ id: "user-1", role: 50 });
    expect(h.entries.get("fr-1")?.data.body).toEqual([
      textBlock("b1", "Premier (edited)"),
      textBlock("local-only", "Note locale"),
      textBlock("b2", "FR:Second"),
    ]);
  });

  it("lists Portable Text block styles on check and translates one picked heading section in place", async () => {
    const heading = (key: string, style: string, text: string) => ({
      _type: "block",
      _key: key,
      style,
      children: [{ _type: "span", _key: `${key}-s`, text, marks: [] }],
      markDefs: [],
    });
    const code = { _type: "code", _key: "c1", code: "x = 1" };
    const h = harness({
      entries: [
        {
          id: "src-1",
          slug: "guide",
          status: "published",
          locale: "en-US",
          data: {
            body: [heading("h1", "h2", "Intro"), textBlock("p1", "First"), heading("h2", "h2", "Pricing"), textBlock("p2", "Free"), code],
          },
          rev: "r-src",
        },
        {
          id: "fr-1",
          slug: "guide",
          status: "draft",
          locale: "fr-FR",
          data: {
            body: [
              heading("h1", "h2", "Intro FR"),
              textBlock("p1", "Premier (edited)"),
              heading("h2", "h2", "Tarifs"),
              textBlock("p2", "Ancien"),
              code,
            ],
          },
          rev: "rev-7",
        },
      ],
    });
    await h.enable();

    const checked = await h.callRest({
      collection: "posts",
      sourceEntryId: "src-1",
      targetLocale: "fr-FR",
      fields: ["body"],
      action: "check",
    });
    expect(outputs.translateEntry.parse(checked)).toEqual(checked);
    expect(checked.blocks?.body).toEqual([
      { key: "h1", type: "block", style: "h2", preview: "Intro", isNew: false },
      { key: "p1", type: "block", style: "normal", preview: "First", isNew: false },
      { key: "h2", type: "block", style: "h2", preview: "Pricing", isNew: false },
      { key: "p2", type: "block", style: "normal", preview: "Free", isNew: false },
      { key: "c1", type: "code", preview: "", isNew: false },
    ]);

    const updated = await h.callRest({
      collection: "posts",
      sourceEntryId: "src-1",
      targetLocale: "fr-FR",
      fields: ["body"],
      blocks: { body: ["h2", "p2"] },
      action: "updateDraft",
    });
    expect(updated.outcome).toBe("updated");
    expect(h.entries.get("fr-1")?.data.body).toEqual([
      heading("h1", "h2", "Intro FR"),
      textBlock("p1", "Premier (edited)"),
      heading("h2", "h2", "FR:Pricing"),
      textBlock("p2", "FR:Free"),
      code,
    ]);
  });

  it("copies text-less picked blocks (such as an image) without calling the model", async () => {
    const image = { _type: "image", _key: "img-1", src: "/pic.png" };
    const h = harness({
      entries: [
        { id: "src-1", slug: "p", status: "published", locale: "en-US", data: { body: [textBlock("b1", "Text"), image] }, rev: "r1" },
        {
          id: "fr-1",
          slug: "p",
          status: "draft",
          locale: "fr-FR",
          data: { body: [textBlock("b1", "Texte"), { _type: "image", _key: "img-1", src: "/old.png" }] },
          rev: "r2",
        },
      ],
    });
    await h.enable();

    const result = await h.callRest({
      collection: "posts",
      sourceEntryId: "src-1",
      targetLocale: "fr-FR",
      fields: ["body"],
      blocks: { body: ["img-1"] },
      action: "updateDraft",
    });

    expect(result.outcome).toBe("updated");
    expect(h.aiRun).not.toHaveBeenCalled();
    expect(h.entries.get("fr-1")?.data.body).toEqual([textBlock("b1", "Texte"), image]);
  });

  it("reports misaligned block fields on check and refuses picked-block updates on them, while allowing whole-field updates", async () => {
    const heading = (key: string, text: string) => ({
      _type: "block",
      _key: key,
      style: "h2",
      children: [{ _type: "span", _key: `${key}-s`, text, marks: [] }],
      markDefs: [],
    });
    const h = harness({
      entries: [
        source({ body: [heading("k1", "Title"), textBlock("k2", "Body")] }),
        // Same `_key` ("k1"), different block style ("normal" vs "h2"): keys are positionally numbered and misaligned.
        frDraft({ body: [textBlock("k1", "Paragraphe"), textBlock("k2", "Suite")] }),
      ],
    });
    await h.enable();

    const checked = await h.callRest({ ...request, fields: ["body"], action: "check" });
    expect(checked.misalignedBlockFields).toEqual(["body"]);
    expect(checked.warnings).toContainEqual(expect.stringContaining("don't line up"));

    await expect(h.callRest({ ...request, fields: ["body"], blocks: { body: ["k1"] }, action: "updateDraft" })).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining("don't line up"),
    });
    expect(h.aiRun).not.toHaveBeenCalled();

    const whole = await h.callRest({ ...request, fields: ["body"], action: "updateDraft" });
    expect(whole.outcome).toBe("updated");
  });

  it("refuses unmatched block keys on updateDraft (migrated translations) and reports them on check", async () => {
    const h = harness({
      entries: [
        {
          id: "src-1",
          slug: "p",
          status: "published",
          locale: "en-US",
          data: { body: [textBlock("src-a", "Alpha"), textBlock("src-b", "Beta")] },
          rev: "r1",
        },
        {
          id: "fr-1",
          slug: "p",
          status: "draft",
          locale: "fr-FR",
          data: { body: [textBlock("migrated-1", "Alpha FR")] },
          rev: "r2",
        },
      ],
    });
    await h.enable();

    const checked = await h.callRest({
      collection: "posts",
      sourceEntryId: "src-1",
      targetLocale: "fr-FR",
      fields: ["body"],
      blocks: { body: ["src-a"] },
      action: "check",
    });
    expect(checked).toMatchObject({
      outcome: "checked",
      fits: true,
      target: { exists: true, id: "fr-1", locale: "fr-FR", status: "draft" },
      unmatchedBlockKeys: { body: ["src-a"] },
      blocks: {
        body: [
          { key: "src-a", type: "block", preview: "Alpha", isNew: true },
          { key: "src-b", type: "block", preview: "Beta", isNew: true },
        ],
      },
    });
    expect(h.aiRun).not.toHaveBeenCalled();

    await expect(
      h.callRest({
        collection: "posts",
        sourceEntryId: "src-1",
        targetLocale: "fr-FR",
        fields: ["body"],
        blocks: { body: ["src-a"] },
        action: "updateDraft",
      }),
    ).rejects.toMatchObject({ status: 409, message: expect.stringContaining("src-a") });
    expect(h.aiRun).not.toHaveBeenCalled();
    expect(h.updatedCalls).toHaveLength(0);
  });

  it("bounds check block lists to MAX_CHECK_BLOCKS with a warning", async () => {
    const many = Array.from({ length: MAX_CHECK_BLOCKS + 5 }, (_, index) => textBlock(`k${index}`, `Line ${index}`));
    const h = harness({
      entries: [{ id: "src-1", slug: "p", status: "published", locale: "en-US", data: { body: many }, rev: "r1" }],
    });
    await h.enable();

    const checked = await h.callRest({
      collection: "posts",
      sourceEntryId: "src-1",
      targetLocale: "fr-FR",
      fields: ["body"],
      action: "check",
    });
    expect(checked.blocks?.body).toHaveLength(MAX_CHECK_BLOCKS);
    expect(checked.warnings).toContainEqual(expect.stringContaining(`showing the first ${MAX_CHECK_BLOCKS}`));
  });

  it("refuses published/scheduled targets, SEO on a collection without SEO, non-source entries, and blocks on createDraft", async () => {
    const h = harness({
      entries: [
        { id: "src-1", slug: "p", status: "published", locale: "en-US", data: { title: "Hi", body: [textBlock("k1", "A")] }, rev: "r1" },
        { id: "fr-1", slug: "p", status: "published", locale: "fr-FR", data: { title: "Salut", body: [textBlock("k1", "A")] }, rev: "r2" },
      ],
    });
    await h.enable();

    await expect(
      h.callRest({ collection: "posts", sourceEntryId: "src-1", targetLocale: "fr-FR", fields: ["title"], action: "updateDraft" }),
    ).rejects.toMatchObject({ status: 409, message: expect.stringContaining("published") });

    const noSeo = harness({
      hasSeo: false,
      entries: [{ id: "src-1", slug: "p", status: "published", locale: "en-US", data: { title: "Hi" }, rev: "r1" }],
    });
    await noSeo.enable();
    await expect(
      noSeo.callRest({ collection: "posts", sourceEntryId: "src-1", targetLocale: "fr-FR", fields: ["seo.title"], action: "check" }),
    ).rejects.toMatchObject({ status: 400, message: expect.stringContaining("SEO") });

    await expect(
      h.callRest({ collection: "posts", sourceEntryId: "fr-1", targetLocale: "fr-FR", fields: ["title"], action: "check" }),
    ).rejects.toMatchObject({ status: 400, message: expect.stringContaining("source locale") });

    await expect(
      h.callRest({
        collection: "posts",
        sourceEntryId: "src-1",
        targetLocale: "de-DE",
        fields: ["body"],
        blocks: { body: ["k1"] },
        action: "createDraft",
      }),
    ).rejects.toMatchObject({ status: 400, message: expect.stringContaining("blocks") });
    expect(h.aiRun).not.toHaveBeenCalled();
  });

  it("returns 409 and does not overwrite when the target draft changes during translation", async () => {
    const h = harness({
      entries: [
        { id: "src-1", slug: "p", status: "published", locale: "en-US", data: { title: "Hello" }, rev: "r1" },
        { id: "fr-1", slug: "p", status: "draft", locale: "fr-FR", data: { title: "Old" }, rev: "rev-1" },
      ],
      aiRun: echoTranslator(async (_model, input) => {
        // Simulate a human editor saving the draft while the model is running.
        const target = h.entries.get("fr-1");
        if (target !== undefined) {
          target.data.title = "Human edit";
          target.rev = "rev-2";
        }
        const user = input.messages?.find((message) => message.role === "user")?.content ?? "";
        return { response: user.replace(/@@([^@]+)@@\n([^\n]*)/g, (_m, id: string, text: string) => `@@${id}@@\nFR:${text}`) };
      }),
    });
    await h.enable();

    await expect(
      h.callRest({ collection: "posts", sourceEntryId: "src-1", targetLocale: "fr-FR", fields: ["title"], action: "updateDraft" }),
    ).rejects.toMatchObject({ status: 409, message: expect.stringContaining("changed") });
    expect(h.entries.get("fr-1")?.data.title).toBe("Human edit");
    expect(await h.aiStorage.get("fr-1")).toBeNull();
  });

  it("translates multi-part entries synchronously with one save, and refuses selections over MAX_SYNC_TRANSLATE_PARTS", async () => {
    // 2 parts: 4 blocks × 10,000 chars = 40,000 chars (> 30,000 per part).
    const twoPartBlocks = Array.from({ length: 4 }, (_, i) => textBlock(`p${i}`, `${i}${"a".repeat(9_999)}`));
    const h = harness({
      entries: [{ id: "src-1", slug: "long", status: "published", locale: "en-US", data: { body: twoPartBlocks }, rev: "r1" }],
    });
    await h.enable();

    const checked = await h.callRest({
      collection: "posts",
      sourceEntryId: "src-1",
      targetLocale: "fr-FR",
      fields: ["body"],
      action: "check",
    });
    expect(checked).toMatchObject({ outcome: "checked", fits: true, partCount: 2 });

    const created = await h.callRest({
      collection: "posts",
      sourceEntryId: "src-1",
      targetLocale: "fr-FR",
      fields: ["body"],
      action: "createDraft",
    });
    expect(created.outcome).toBe("created");
    expect(h.createdCalls).toHaveLength(1);
    expect(created.usage?.calls).toBeGreaterThanOrEqual(2);

    // > MAX_SYNC_TRANSLATE_PARTS (5 parts: 15 blocks × 10,000 chars = 150,000 chars).
    const hugeBlocks = Array.from({ length: 15 }, (_, i) => textBlock(`h${i}`, `${i}${"b".repeat(9_999)}`));
    const huge = harness({
      entries: [{ id: "src-1", slug: "huge", status: "published", locale: "en-US", data: { body: hugeBlocks }, rev: "r1" }],
    });
    await huge.enable();

    const hugeCheck = await huge.callRest({
      collection: "posts",
      sourceEntryId: "src-1",
      targetLocale: "fr-FR",
      fields: ["body"],
      action: "check",
    });
    expect(hugeCheck).toMatchObject({
      outcome: "checked",
      fits: false,
      tooLarge: expect.stringContaining(`limit of ${MAX_SYNC_TRANSLATE_PARTS}`),
    });
    expect(hugeCheck.partCount).toBeGreaterThan(MAX_SYNC_TRANSLATE_PARTS);
    expect(hugeCheck.blocks?.body).toHaveLength(15);

    await expect(
      huge.callRest({ collection: "posts", sourceEntryId: "src-1", targetLocale: "fr-FR", fields: ["body"], action: "createDraft" }),
    ).rejects.toMatchObject({ status: 400 });
    expect(huge.aiRun).not.toHaveBeenCalled();
  });

  it("saves nothing when a later part fails or the synchronous deadline expires", async () => {
    const twoPartBlocks = Array.from({ length: 4 }, (_, i) => textBlock(`p${i}`, `${i}${"a".repeat(9_999)}`));
    let calls = 0;
    const failing = harness({
      entries: [{ id: "src-1", slug: "long", status: "published", locale: "en-US", data: { body: twoPartBlocks }, rev: "r1" }],
      aiRun: echoTranslator(async (_model, input) => {
        calls += 1;
        if (calls >= 2) throw new Error("provider boom");
        const user = input.messages?.find((message) => message.role === "user")?.content ?? "";
        return { response: user.replace(/@@([^@]+)@@\n([^\n]*)/g, (_m, id: string, text: string) => `@@${id}@@\nFR:${text}`) };
      }),
    });
    await failing.enable();

    await expect(
      failing.callRest({ collection: "posts", sourceEntryId: "src-1", targetLocale: "fr-FR", fields: ["body"], action: "createDraft" }),
    ).rejects.toMatchObject({ status: 502 });
    expect(failing.createdCalls).toHaveLength(0);

    const slow = harness({
      syncTranslateTimeoutMs: 25,
      entries: [{ id: "src-1", slug: "slow", status: "published", locale: "en-US", data: { title: "Hi" }, rev: "r1" }],
      aiRun: echoTranslator(() => new Promise((resolve) => setTimeout(() => resolve({ response: "" }), 200))),
    });
    await slow.enable();

    await expect(
      slow.callRest({ collection: "posts", sourceEntryId: "src-1", targetLocale: "fr-FR", fields: ["title"], action: "createDraft" }),
    ).rejects.toMatchObject({ status: 504, code: "TRANSLATION_TIMEOUT" });
    expect(slow.createdCalls).toHaveLength(0);
  });
});

describe("agent/translate-entry (MCP)", () => {
  it("runs check and createDraft without update switch or confirmation, and ignores stray keys", async () => {
    const h = harness({
      entries: [{ id: "src-1", slug: "a", status: "published", locale: "en-US", data: { title: "Hello" }, rev: "r1" }],
    });
    await h.enable();

    const checked = await h.callAgent({
      collection: "posts",
      sourceEntryId: "src-1",
      targetLocale: "fr-FR",
      fields: ["title"],
      action: "check",
      settings: { model: "model-a" },
      updateExisting: true,
    });
    expect(checked.outcome).toBe("checked");

    const created = await h.callAgent({
      collection: "posts",
      sourceEntryId: "src-1",
      targetLocale: "fr-FR",
      fields: ["title"],
      settings: { model: "model-a" },
      updateExisting: true,
    });
    expect(created).toMatchObject({
      outcome: "created",
      translation: { id: "created-1", published: false },
    });
    // Used configured locale model (model-b), ignoring stray settings.model.
    expect(h.aiRun).toHaveBeenCalledWith("model-b", expect.anything());
    expect(h.publishedCalls).toEqual([]);
  });

  it("refuses updateDraft when agentsMayUpdateExisting is off", async () => {
    const h = harness({
      entries: [
        { id: "src-1", slug: "a", status: "published", locale: "en-US", data: { title: "Hello" }, rev: "r1" },
        { id: "fr-1", slug: "a", status: "draft", locale: "fr-FR", data: { title: "Old" }, rev: "rev-1" },
      ],
    });
    await h.enable();

    await expect(
      h.callAgent({ collection: "posts", sourceEntryId: "src-1", targetLocale: "fr-FR", fields: ["title"], action: "updateDraft" }),
    ).rejects.toMatchObject({ status: 403, message: expect.stringContaining("administrator") });
    expect(h.aiRun).not.toHaveBeenCalled();
    expect(h.updatedCalls).toHaveLength(0);
  });

  it("requires confirmation for updateDraft and invalidates it when args, user, target revision, or source text change", async () => {
    const h = harness({
      entries: [
        {
          id: "src-1",
          slug: "a",
          status: "published",
          locale: "en-US",
          data: { title: "Hello", body: [textBlock("b1", "One"), textBlock("b2", "Two")] },
          rev: "r1",
        },
        {
          id: "fr-1",
          slug: "a",
          status: "draft",
          locale: "fr-FR",
          data: { title: "Old", body: [textBlock("b1", "Un"), textBlock("b2", "Deux")] },
          rev: "rev-1",
        },
      ],
    });
    await h.enable();
    await h.allowAgentUpdates(true);

    const request = {
      collection: "posts",
      sourceEntryId: "src-1",
      targetLocale: "fr-FR",
      fields: ["body"],
      blocks: { body: ["b1"] },
      action: "updateDraft" as const,
    };

    const plan = await h.callAgent(request);
    expect(plan).toMatchObject({
      outcome: "confirmation_required",
      summary: expect.stringContaining("1 picked block"),
      confirm: expect.stringMatching(/^[0-9a-f]{32}$/),
    });
    expect(h.aiRun).not.toHaveBeenCalled();
    expect(h.updatedCalls).toHaveLength(0);

    // Different user → rejected back to a new plan.
    const otherUser = await h.callAgent({ ...request, confirm: plan.confirm }, "user-2");
    expect(otherUser.outcome).toBe("confirmation_required");
    expect(otherUser.confirm).not.toBe(plan.confirm);

    // Different picked blocks → new plan.
    const otherBlocks = await h.callAgent({ ...request, blocks: { body: ["b2"] }, confirm: plan.confirm });
    expect(otherBlocks.outcome).toBe("confirmation_required");
    expect(otherBlocks.confirm).not.toBe(plan.confirm);

    // Target draft revision changed → old confirm no longer valid.
    const target = h.entries.get("fr-1");
    if (target !== undefined) target.rev = "rev-2";
    const afterTargetEdit = await h.callAgent({ ...request, confirm: plan.confirm });
    expect(afterTargetEdit.outcome).toBe("confirmation_required");
    expect(afterTargetEdit.confirm).not.toBe(plan.confirm);

    // Source text changed → confirm bound to rev-2 is invalidated too.
    const source = h.entries.get("src-1");
    if (source !== undefined) source.data.body = [textBlock("b1", "One edited"), textBlock("b2", "Two")];
    const afterSourceEdit = await h.callAgent({ ...request, confirm: afterTargetEdit.confirm });
    expect(afterSourceEdit.outcome).toBe("confirmation_required");
    expect(afterSourceEdit.confirm).not.toBe(afterTargetEdit.confirm);

    // Exact match executes the update.
    const updated = await h.callAgent({ ...request, confirm: afterSourceEdit.confirm });
    expect(updated).toMatchObject({
      outcome: "updated",
      translation: { id: "fr-1", locale: "fr-FR", published: false },
      fieldsWritten: ["body"],
    });
    expect(h.entries.get("fr-1")?.data.body).toEqual([textBlock("b1", "FR:One edited"), textBlock("b2", "Deux")]);
  });
});

const source = (data: Record<string, unknown>): StoredEntry => ({
  id: "src-1",
  slug: "p",
  status: "published",
  locale: "en-US",
  data,
  rev: "r1",
});
const frDraft = (data: Record<string, unknown>, extra: Partial<StoredEntry> = {}): StoredEntry => ({
  id: "fr-1",
  slug: "p",
  status: "draft",
  locale: "fr-FR",
  data,
  rev: "rev-1",
  ...extra,
});
const request = { collection: "posts", sourceEntryId: "src-1", targetLocale: "fr-FR" };

describe("translate-entry edge cases", () => {
  it("refuses a collection that is not enabled, over REST and MCP, before any model call", async () => {
    const h = harness({ entries: [source({ title: "Hi" }), frDraft({ title: "Salut" })] });
    await h.allowAgentUpdates(true);

    for (const action of ["check", "createDraft", "updateDraft"] as const) {
      await expect(h.callRest({ ...request, fields: ["title"], action })).rejects.toMatchObject({ status: 403 });
      await expect(h.callAgent({ ...request, fields: ["title"], action })).rejects.toMatchObject({ status: 403 });
    }
    expect(h.aiRun).not.toHaveBeenCalled();
    expect(h.createdCalls).toHaveLength(0);
    expect(h.updatedCalls).toHaveLength(0);
  });

  it("returns 404 for updateDraft with no target, and refuses a scheduled target but reports it on check", async () => {
    const missing = harness({ entries: [source({ title: "Hi" })] });
    await missing.enable();
    await expect(missing.callRest({ ...request, fields: ["title"], action: "updateDraft" })).rejects.toMatchObject({ status: 404 });

    const scheduled = harness({ entries: [source({ title: "Hi" }), frDraft({ title: "Salut" }, { status: "scheduled" })] });
    await scheduled.enable();
    await expect(scheduled.callRest({ ...request, fields: ["title"], action: "updateDraft" })).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining("scheduled"),
    });
    const checked = await scheduled.callRest({ ...request, fields: ["title"], action: "check" });
    expect(checked.warnings).toContainEqual(expect.stringContaining("scheduled"));
    expect(scheduled.aiRun).not.toHaveBeenCalled();
    expect(scheduled.updatedCalls).toHaveLength(0);
  });

  it("rejects blocks on a non-block field, an unknown source block key, and blocks for an unselected field", async () => {
    const h = harness({ entries: [source({ title: "Hi", body: [textBlock("b1", "One")] }), frDraft({ body: [textBlock("b1", "Un")] })] });
    await h.enable();

    for (const input of [
      { fields: ["title"], blocks: { title: ["b1"] } },
      { fields: ["body"], blocks: { body: ["nope"] } },
      { fields: ["title"], blocks: { body: ["b1"] } },
    ]) {
      for (const action of ["check", "updateDraft"] as const) {
        await expect(h.callRest({ ...request, ...input, action })).rejects.toMatchObject({ status: 400 });
      }
    }
    expect(h.aiRun).not.toHaveBeenCalled();
  });

  it("treats `blocks: {}` as no block picking", async () => {
    const h = harness({ entries: [source({ body: [textBlock("b1", "One")] })] });
    await h.enable();
    const result = await h.callRest({ ...request, fields: ["body"], blocks: {}, action: "createDraft" });
    expect(result.outcome).toBe("created");
    expect(h.entries.get("created-1")?.data.body).toEqual([textBlock("b1", "FR:One")]);
  });

  it("check reads the target's draft revision overlaid on published data", async () => {
    const h = harness({
      entries: [
        source({ body: [textBlock("b1", "One"), textBlock("b2", "Two")] }),
        frDraft({ body: [textBlock("b1", "Un")] }, { draftData: { body: [textBlock("b1", "Un"), textBlock("b2", "Deux")] } }),
      ],
    });
    await h.enable();
    const checked = await h.callRest({ ...request, fields: ["body"], blocks: { body: ["b2"] }, action: "check" });
    expect(checked.unmatchedBlockKeys).toBeUndefined();
    expect(checked.blocks?.body?.map(({ key, isNew }) => [key, isNew])).toEqual([
      ["b1", false],
      ["b2", false],
    ]);
  });

  it("check reports an oversized selection as not fitting, while createDraft refuses it with 400", async () => {
    const huge = Array.from({ length: 26 }, (_, i) => textBlock(`k${i}`, "x".repeat(19_999)));
    const h = harness({ entries: [source({ body: huge })] });
    await h.enable();
    const checked = await h.callRest({ ...request, fields: ["body"], action: "check" });
    expect(checked).toMatchObject({ outcome: "checked", fits: false, partCount: 0, tooLarge: expect.stringContaining("500000") });
    await expect(h.callRest({ ...request, fields: ["body"], action: "createDraft" })).rejects.toMatchObject({ status: 400 });
    expect(h.aiRun).not.toHaveBeenCalled();
  });

  it("saves nothing when the request is aborted before or during translation", async () => {
    const entries = [source({ title: "Hi" }), frDraft({ title: "Old" })];

    const before = harness({ entries: [entries[0] as StoredEntry] });
    await before.enable();
    const early = new AbortController();
    early.abort();
    await expect(before.callRest({ ...request, fields: ["title"] }, "user-1", early.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(before.aiRun).not.toHaveBeenCalled();
    expect(before.createdCalls).toHaveLength(0);

    const during = new AbortController();
    const mid = harness({
      entries,
      aiRun: echoTranslator(async () => {
        during.abort();
        return { response: "" };
      }),
    });
    await mid.enable();
    await expect(mid.callRest({ ...request, fields: ["title"], action: "updateDraft" }, "user-1", during.signal)).rejects.toThrow();
    expect(mid.updatedCalls).toHaveLength(0);
    expect(mid.entries.get("fr-1")?.data.title).toBe("Old");
  });

  it("keeps the MCP confirm value stable when fields or picked blocks are reordered or repeated", async () => {
    const body = [textBlock("b1", "One"), textBlock("b2", "Two")];
    const h = harness({
      entries: [
        source({ title: "Hi", body, layout: [{ _type: "hero", _key: "h1", headline: "Big" }] }),
        frDraft({ title: "Salut", body, layout: [{ _type: "hero", _key: "h1", headline: "Gros" }] }),
      ],
    });
    await h.enable();
    await h.allowAgentUpdates(true);

    const first = await h.callAgent({
      ...request,
      fields: ["title", "body", "layout"],
      blocks: { body: ["b1", "b2"], layout: ["h1"] },
      action: "updateDraft",
    });
    expect(first.summary).toContain("title (replaced entirely)");
    expect(first.summary).toContain("body (2 picked blocks replaced in place)");
    const reordered = await h.callAgent({
      ...request,
      fields: ["layout", "title", "body", "title"],
      blocks: { layout: ["h1", "h1"], body: ["b2", "b1"] },
      action: "updateDraft",
    });
    expect(reordered.confirm).toBe(first.confirm);
  });
});

describe("translate-entry publishing and SEO", () => {
  const sourceWithSeo = (): StoredEntry => ({
    id: "src-1",
    slug: "p",
    status: "published",
    locale: "en-US",
    data: { title: "Hello" },
    rev: "r1",
    seo: { title: "Hello SEO", description: "About hello", image: null, canonical: null, noIndex: false },
  });

  it("publishes a created draft when asked", async () => {
    const h = harness({ entries: [sourceWithSeo()] });
    await h.enable();

    const result = await h.callRest({
      collection: "posts",
      sourceEntryId: "src-1",
      targetLocale: "fr-FR",
      fields: ["title"],
      publish: true,
    });

    expect(result).toMatchObject({ outcome: "created", translation: { id: "created-1", published: true } });
    expect(h.publishedCalls).toEqual([{ id: "created-1", options: { _rev: "rev-1", actor: { id: "user-1", role: 50 } } }]);
    expect(h.entries.get("created-1")?.status).toBe("published");
  });

  it("publishes an updated draft when asked, forwarding the post-save revision and actor", async () => {
    const h = harness({ entries: [sourceWithSeo(), frDraft({ title: "Salut" })] });
    await h.enable();

    const result = await h.callRest({
      collection: "posts",
      sourceEntryId: "src-1",
      targetLocale: "fr-FR",
      fields: ["title"],
      action: "updateDraft",
      publish: true,
    });

    expect(result).toMatchObject({ outcome: "updated", translation: { id: "fr-1", published: true } });
    expect(h.publishedCalls).toEqual([{ id: "fr-1", options: { _rev: "rev-1-next", actor: { id: "user-1", role: 50 } } }]);
  });

  it("keeps the saved draft and warns when publishing fails", async () => {
    const h = harness({
      entries: [sourceWithSeo()],
      onPublish: async () => ({ success: false, error: { code: "PUBLISH_REJECTED", message: "slug taken" } }),
    });
    await h.enable();

    const result = await h.callRest({
      collection: "posts",
      sourceEntryId: "src-1",
      targetLocale: "fr-FR",
      fields: ["title"],
      publish: true,
    });

    expect(result).toMatchObject({ outcome: "created", translation: { id: "created-1", published: false } });
    expect(result.warnings).toContainEqual(expect.stringContaining("publishing failed: slug taken"));
    expect(h.entries.get("created-1")).toBeDefined();
  });

  it("writes SEO text to the SEO panel, not into data, and keeps it out of the AI flag hashes", async () => {
    const h = harness({ entries: [sourceWithSeo(), frDraft({ title: "Salut" })] });
    await h.enable();

    const result = await h.callRest({
      collection: "posts",
      sourceEntryId: "src-1",
      targetLocale: "fr-FR",
      fields: ["title", "seo.title", "seo.description"],
      action: "updateDraft",
    });

    expect(result).toMatchObject({ outcome: "updated", fieldsWritten: ["title", "seo.title", "seo.description"] });
    const body = h.updatedCalls[0]?.body;
    expect(body?.data).toEqual({ title: "FR:Hello" });
    expect(body?.seo).toEqual({ title: "FR:Hello SEO", description: "FR:About hello" });
    expect(await h.aiStorage.get("fr-1")).toMatchObject({ fieldHashes: { title: expect.any(String) } });
    const hashes = (await h.aiStorage.get("fr-1")) as { fieldHashes: Record<string, string> };
    expect(Object.keys(hashes.fieldHashes)).toEqual(["title"]);
  });

  it("creates a draft with translated SEO", async () => {
    const h = harness({ entries: [sourceWithSeo()] });
    await h.enable();

    const result = await h.callRest({
      collection: "posts",
      sourceEntryId: "src-1",
      targetLocale: "fr-FR",
      fields: ["title", "seo.title"],
    });

    expect(result).toMatchObject({ outcome: "created", fieldsWritten: ["title", "seo.title"] });
    expect(h.createdCalls[0]?.data).toEqual({ title: "FR:Hello" });
    expect(h.createdCalls[0]?.seo).toEqual({ title: "FR:Hello SEO" });
  });

  it("does not set or bump the AI flag for SEO-only createDraft or updateDraft", async () => {
    const created = harness({ entries: [sourceWithSeo()] });
    await created.enable();
    const createResult = await created.callRest({
      collection: "posts",
      sourceEntryId: "src-1",
      targetLocale: "fr-FR",
      fields: ["seo.title"],
    });
    expect(createResult).toMatchObject({ outcome: "created", fieldsWritten: ["seo.title"] });
    expect(await created.aiStorage.get("created-1")).toBeNull();

    const updated = harness({ entries: [sourceWithSeo(), frDraft({ title: "Salut" })] });
    await updated.enable();
    const updateResult = await updated.callRest({
      collection: "posts",
      sourceEntryId: "src-1",
      targetLocale: "fr-FR",
      fields: ["seo.title"],
      action: "updateDraft",
    });
    expect(updateResult).toMatchObject({ outcome: "updated", fieldsWritten: ["seo.title"] });
    expect(await updated.aiStorage.get("fr-1")).toBeNull();
  });

  it("warns on check that SEO text takes effect immediately, and allows MCP check without agentsMayPublish", async () => {
    const h = harness({ entries: [sourceWithSeo(), frDraft({ title: "Salut" })] });
    await h.enable();

    const checked = await h.callRest({
      collection: "posts",
      sourceEntryId: "src-1",
      targetLocale: "fr-FR",
      fields: ["seo.title"],
      action: "check",
    });

    expect(checked.outcome).toBe("checked");
    expect(checked.warnings).toContainEqual(expect.stringContaining("takes effect as soon as it is saved"));

    const agentChecked = await h.callAgent({
      collection: "posts",
      sourceEntryId: "src-1",
      targetLocale: "fr-FR",
      fields: ["seo.title"],
      action: "check",
    });
    expect(agentChecked.outcome).toBe("checked");
    expect(h.aiRun).not.toHaveBeenCalled();
  });

  it("needs the agentsMayPublish switch for MCP publish and SEO, and confirms a publish", async () => {
    const h = harness({ entries: [sourceWithSeo()] });
    await h.enable();
    const base = { collection: "posts", sourceEntryId: "src-1", targetLocale: "fr-FR", fields: ["title"] };

    await expect(h.callAgent({ ...base, publish: true })).rejects.toMatchObject({
      status: 403,
      message: expect.stringContaining("publish translations"),
    });
    await expect(h.callAgent({ ...base, fields: ["seo.title"] })).rejects.toMatchObject({
      status: 403,
      message: expect.stringContaining("SEO"),
    });
    expect(h.aiRun).not.toHaveBeenCalled();
    expect(h.createdCalls).toHaveLength(0);

    await h.kv.set("settings:translation", { agentsMayPublish: true });
    const plan = await h.callAgent({ ...base, publish: true });
    expect(plan).toMatchObject({
      outcome: "confirmation_required",
      summary: expect.stringContaining("published as soon as it is saved"),
      confirm: expect.stringMatching(/^[0-9a-f]{32}$/),
    });

    // A confirm for a draft-only save must not be reusable to publish.
    const draftOnly = await h.callAgent(base);
    expect(draftOnly.outcome).toBe("created");
    expect(draftOnly.translation).toMatchObject({ id: "created-1", published: false });
  });

  it("gives a different confirm when only publish changes", async () => {
    const h = harness({ entries: [sourceWithSeo(), frDraft({ title: "Salut" })] });
    await h.enable();
    await h.kv.set("settings:translation", { agentsMayPublish: true, agentsMayUpdateExisting: true });
    const base = { collection: "posts", sourceEntryId: "src-1", targetLocale: "fr-FR", fields: ["title"], action: "updateDraft" as const };

    const draftPlan = await h.callAgent(base);
    const publishPlan = await h.callAgent({ ...base, publish: true });
    expect(draftPlan.outcome).toBe("confirmation_required");
    expect(publishPlan.outcome).toBe("confirmation_required");
    expect(publishPlan.confirm).not.toBe(draftPlan.confirm);
  });
});

describe("translate-entry contract surface", () => {
  it("is documented in OpenAPI and accepts only the narrowed MCP arguments", () => {
    const post = (createOpenApiDocument().paths[`${POLYSTELLA_API_BASE}/translate-entry`] as { post?: { operationId?: string } })?.post;
    expect(post?.operationId).toBe("translateEntry");

    const valid = { ...request, fields: ["title"], action: "updateDraft", confirm: "abc" };
    expect(MCP_TOOLS.translate_entry.input.safeParse(valid).success).toBe(true);
    expect(MCP_TOOLS.translate_entry.input.safeParse({ ...valid, publish: true }).success).toBe(true);
    expect(MCP_TOOLS.translate_entry.input.safeParse({ ...valid, settings: { model: "model-a" } }).success).toBe(false);
    expect(MCP_TOOLS.translate_entry.input.safeParse({ ...valid, action: "publish" }).success).toBe(false);
    expect(MCP_TOOLS.translate_entry.input.safeParse({ ...valid, blocks: { title: [] } }).success).toBe(false);
  });
});
