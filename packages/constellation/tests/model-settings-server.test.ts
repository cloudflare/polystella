import { beforeEach, describe, expect, it } from "vitest";

import {
  type ApprovalRequest,
  type DeploymentModels,
  type Entity,
  type ModelSettings,
  type Scope,
  deletionImpact,
  describeBreak,
  modelCatalog,
  modelSettingsBreaks,
  modelSettingsKey,
  previewDigest,
  resolveModelSettings,
  scopeKey,
} from "../src/index.js";
import { sqlite } from "../src/node/index.js";
import {
  type ConstellationState,
  type MachineIdentity,
  type SignedInUser,
  type SqlDatabase,
  createConstellation,
  memorySnapshots,
} from "../src/server/index.js";
import {
  BLOG,
  BLOG_DE,
  GLOBAL,
  SHARED_DE,
  asSeenNow,
  at,
  inflection,
  project,
  rule,
  term,
  fingerprintOf,
  previewing,
  readingEverything,
} from "./fixtures.js";
import { migrate } from "../src/server/sql.js";
import { loadModelSettings, saveModelSettings } from "../src/server/store.js";

const ADMIN = { email: "inger@example.com", name: "Inger" };
const EDITOR = { email: "roberta@example.com", name: "Roberta" };
const MODELS: DeploymentModels = {
  available: [
    { id: "deepseek", label: "DeepSeek", price: { inputPerMillion: 0.27, outputPerMillion: 1.1 } },
    { id: "gpt", label: "GPT" },
    { id: "llama", label: "Llama" },
    { id: "claude-opus-4-7", label: "Claude" },
  ],
  limits: { maxTokens: 8192 },
};
const SOURCES = [
  { id: "default", name: "Help center" },
  { id: "mobile", name: "Mobile app" },
];
const MOBILE = at("blog", "global", "mobile");
const MOBILE_DE = at("blog", "de-DE", "mobile");

let user: SignedInUser | MachineIdentity | null;
let db: SqlDatabase;
let app: ReturnType<typeof createConstellation>;

const start = (database: SqlDatabase = db, models: DeploymentModels | null = MODELS) => {
  app = readingEverything(previewing(createConstellation))({
    db: database,
    snapshots: memorySnapshots(),
    identity: async () => user,
    admins: [ADMIN.email],
    models: models ?? undefined,
  });
};

beforeEach(() => {
  user = ADMIN;
  db = sqlite();
  start();
});

async function call(method: string, path: string, body?: unknown) {
  body = await asSeenNow(body, stateOf);
  const response = await app.fetch(
    new Request(`https://constellation.test${path}`, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? null : JSON.stringify(body),
    }),
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> & { error?: string } };
}

const stateOf = async () => (await call("GET", "/api/state")).body as unknown as ConstellationState;
const draft = (after: Entity) => call("POST", "/api/drafts", { items: [{ after }] });
/** What publishing every draft removes, and the fingerprint of its preview. */
async function preview() {
  const state = await stateOf();
  const impact = deletionImpact(state, state.drafts);
  return { refs: state.drafts.map((d) => d.ref), impact, fingerprint: await fingerprintOf(app, state.drafts) };
}
const publishAll = async (fingerprint?: string) => {
  const { refs, fingerprint: now } = await preview();
  return call("POST", "/api/publish", { refs, note: "", fingerprint: fingerprint ?? now });
};
const revisionAt = async (scope: Scope) =>
  (await stateOf()).modelSettings.find((r) => JSON.stringify(r.scope) === JSON.stringify(scope))?.revision ?? 0;
const setModels = async (scope: Scope, settings: ModelSettings | null, revision?: number) =>
  call("POST", "/api/model-settings", { scope, settings, revision: revision ?? (await revisionAt(scope)) });
const setGrants = (grants: { project: string; source: string; locale: string }[]) =>
  call("POST", "/api/people", { email: EDITOR.email, name: EDITOR.name, grants });

async function seed() {
  await draft({ kind: "project", value: project("blog", ["de-DE", "ja-JP"], { sources: SOURCES }) });
  await draft({ kind: "project", value: project("www", ["de-DE"]) });
  await draft({ kind: "rule", value: rule("g", "voice", GLOBAL, "Be friendly.") });
  expect((await publishAll()).status).toBe(200);
}

describe("a locale that content is only written in", () => {
  const VIEW = at("blog", "en", "mobile");
  const SHARED_EN = at("shared", "en");
  const SHARED_CHAIN = { chain: ["llama"] };

  it.each<[string, ModelSettings, ModelSettings | null, string | null, ModelSettings, string]>([
    ["unavailable", SHARED_CHAIN, null, "llama", { chain: ["gpt"] }, "Set another chain on blog · Mobile app."],
    [
      "not-allowed",
      SHARED_CHAIN,
      { allowed: ["gpt"] },
      null,
      { allowed: ["gpt"], chain: ["gpt"] },
      "Change the chain on blog · Mobile app to allowed models",
    ],
    [
      "temperature",
      { temperature: 0.5 },
      { chain: ["claude-opus-4-7"] },
      null,
      { chain: ["claude-opus-4-7"], temperature: null },
      "Choose to send no temperature on blog · Mobile app,",
    ],
  ])("names a layer that can be saved when its settings fail (%s), and a fix there clears it", async (...row) => {
    const [problem, shared, mobile, dropped, fix, advice] = row;
    const blog = (sourceLocale: string) => project("blog", ["de-DE"], { sourceLocale, sources: SOURCES });
    await draft({ kind: "project", value: blog("fr-FR") });
    await draft({ kind: "project", value: project("www", ["en"]) });
    expect((await publishAll()).status).toBe(200);
    expect((await setModels(SHARED_EN, shared)).status).toBe(200);
    if (mobile) expect((await setModels(MOBILE, mobile)).status).toBe(200);
    // Nothing is translated into English any more, but the bookshop's texts are now written in it.
    await draft({ kind: "project", value: blog("en") });
    await draft({ kind: "project", value: project("www", ["de-DE"]) });
    expect((await publishAll()).status).toBe(200);
    const models = { ...MODELS, available: MODELS.available.filter(({ id }) => id !== dropped) };
    start(db, models);

    const messages = async () => {
      const { workspace, modelSettings } = await stateOf();
      const catalog = modelCatalog(models);
      const breaks = modelSettingsBreaks(catalog, workspace, modelSettings).filter((b) => scopeKey(b.view) === scopeKey(VIEW));
      return breaks.map((b) => [b.problem, describeBreak(catalog, workspace, b)]);
    };
    expect(await messages()).toEqual([[problem, expect.stringContaining(advice)]]);
    expect((await setModels(VIEW, fix)).status).toBe(400);
    expect((await setModels(SHARED_EN, { chain: ["gpt"] })).status).toBe(400);
    expect((await setModels(MOBILE, fix)).status).toBe(200);
    expect(await messages()).toEqual([]);
  });
});

describe("a view with no model left", () => {
  it.each(["en", "de-DE"])(
    "names the layers whose allowed lists exclude every model, and changing those clears it (%s)",
    async (locale) => {
      await seed();
      const llama = { allowed: ["llama"] };
      for (const scope of [GLOBAL, BLOG]) expect((await setModels(scope, llama)).status).toBe(200);
      const models = { ...MODELS, available: MODELS.available.filter(({ id }) => id !== "llama") };
      start(db, models);

      const view = at("blog", locale, "mobile");
      const broken = async () => {
        const { workspace, modelSettings } = await stateOf();
        const catalog = modelCatalog(models);
        const found = modelSettingsBreaks(catalog, workspace, modelSettings).filter((b) => scopeKey(b.view) === scopeKey(view));
        return found.map((b) => ({ layers: b.excludedBy, text: describeBreak(catalog, workspace, b) }));
      };
      const text = (lists: string) =>
        `blog · Mobile app · ${locale} has no model left to use: every model is excluded by the allowed ${lists}`;
      expect(await broken()).toEqual([
        {
          layers: [GLOBAL, BLOG],
          text: text("lists on Global and blog. Change or reset those lists, broadest first, until a model is left."),
        },
      ]);
      // Lists only narrow, so nothing saved on the source can bring a model back.
      expect((await setModels(MOBILE, { allowed: ["gpt"] })).status).toBe(400);
      expect((await setModels(GLOBAL, null)).status).toBe(200);
      expect(await broken()).toEqual([{ layers: [BLOG], text: text("list on blog. Change or reset that list until a model is left.") }]);
      expect((await setModels(BLOG, { allowed: ["gpt"] })).status).toBe(200);
      expect(await broken()).toEqual([]);
    },
  );

  it("names them in the answer that refuses an edit", async () => {
    await seed();
    expect((await setModels(MOBILE, { allowed: ["llama"] })).status).toBe(200);
    const refused = await setModels(BLOG, { allowed: ["gpt"] });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toContain("excluded by the allowed lists on blog and blog · Mobile app.");
    expect(refused.body.breaks).toMatchObject([{ excludedBy: [BLOG, MOBILE] }, {}, {}]);
  });
});

describe("model settings routes", () => {
  it("keeps inflection rules and model settings apart: publishing one never changes the other", async () => {
    await seed();
    await draft({ kind: "term", value: term("cart", BLOG_DE, "cart", "Warenkorb", { inflections: true }) });
    expect((await publishAll()).status).toBe(200);
    expect((await setModels(BLOG_DE, { chain: ["deepseek"] })).status).toBe(200);
    const before = await stateOf();

    await draft({ kind: "inflection", value: inflection("en", { suffixes: [["", "s"]] }) });
    expect((await publishAll()).status).toBe(200);
    const ruled = await stateOf();
    expect(ruled.modelSettings).toEqual(before.modelSettings);
    expect(ruled.releases.length).toBeGreaterThan(before.releases.length);

    expect((await setModels(BLOG_DE, { chain: ["gpt"] })).status).toBe(200);
    const after = await stateOf();
    expect(after.workspace.inflections).toEqual(ruled.workspace.inflections);
    expect(after.releases).toEqual(ruled.releases);
    expect(after.drafts).toEqual([]);
  });

  it("shows the deployment's models and limits, and applies a change at once without a release", async () => {
    await seed();
    const { body: account } = await call("POST", "/api/service-accounts", {
      name: "Build",
      grants: [{ project: "blog", source: "*", locale: "*", permissions: ["glossary:read"] }],
      key: { name: "Build key" },
    });
    const { secret } = account.key as { secret: string };
    const bundle = async () => {
      const response = await app.fetch(
        new Request("https://constellation.test/glossaries/blog/default.json", {
          headers: { authorization: `Bearer ${secret}` },
        }),
      );
      expect(response.status).toBe(200);
      return response.text();
    };
    const before = await stateOf();
    const bundleBefore = await bundle();
    expect(before.models?.available.map((m) => m.id)).toEqual(["deepseek", "gpt", "llama", "claude-opus-4-7"]);
    expect(before.models?.available[0]?.price).toEqual({ inputPerMillion: 0.27, outputPerMillion: 1.1 });
    expect(before.models?.limits.maxTokens).toBe(8192);
    expect(before.modelSettings).toEqual([]);

    const saved = await setModels(BLOG_DE, { chain: ["deepseek", "gpt"], maxTokens: 4096 });
    expect(saved.status).toBe(200);
    const after = saved.body as unknown as ConstellationState;
    expect(after.modelSettings).toEqual([{ scope: BLOG_DE, settings: { chain: ["deepseek", "gpt"], maxTokens: 4096 }, revision: 1 }]);
    expect(after.releases).toEqual(before.releases);
    expect(after.drafts).toEqual([]);
    expect(await bundle()).toBe(bundleBefore);
    expect(after.events[0]).toMatchObject({
      type: "models",
      by: ADMIN.email,
      title: "Inger changed the model settings for blog · de-DE",
      detail: "Chain: DeepSeek, then GPT · Max output tokens 4096",
    });
    expect(
      resolveModelSettings({
        catalog: after.models!,
        settings: after.modelSettings,
        workspace: after.workspace,
        project: "blog",
        source: "mobile",
        locale: "de-DE",
      }),
    ).toEqual({ chain: ["deepseek", "gpt"], maxTokens: 4096 });

    const reset = await setModels(BLOG_DE, null);
    expect((reset.body as unknown as ConstellationState).modelSettings).toEqual([]);
    expect((reset.body as unknown as ConstellationState).events[0]).toMatchObject({
      title: "Inger reset the model settings for blog · de-DE",
      detail: "Inherits everything · was: Chain: DeepSeek, then GPT · Max output tokens 4096",
    });
  });

  it("needs publish rights on that layer: a source grant sets its source but not the project", async () => {
    await seed();
    await setGrants([{ project: "blog", source: "mobile", locale: "*" }]);
    user = EDITOR;
    expect((await setModels(MOBILE, { chain: ["gpt"] })).status).toBe(200);
    expect((await setModels(MOBILE_DE, { maxTokens: 1024 })).status).toBe(200);
    for (const scope of [BLOG, BLOG_DE, SHARED_DE, GLOBAL, at("blog", "de-DE", "default"), at("www", "de-DE", "default")]) {
      const refused = await setModels(scope, { chain: ["gpt"] });
      expect(refused.status, JSON.stringify(scope)).toBe(403);
      expect(refused.body.error).toContain("needs publish rights");
    }
  });

  it("never lets a source-only grant widen the project's list", async () => {
    await seed();
    expect((await setModels(BLOG, { allowed: ["deepseek", "gpt"] })).status).toBe(200);
    await setGrants([{ project: "blog", source: "mobile", locale: "*" }]);
    user = EDITOR;
    const wider = await setModels(MOBILE, { allowed: ["gpt", "llama"] });
    expect(wider.status).toBe(400);
    expect(wider.body.error).toBe("Llama can't be allowed here: a layer below doesn't allow it.");
    expect((await setModels(MOBILE, { chain: ["llama"] })).body.error).toBe("The chain uses Llama, which this layer doesn't allow.");
    expect((await setModels(MOBILE, { allowed: ["gpt"], chain: ["gpt"] })).status).toBe(200);
  });

  it("checks values against the deployment's limits and Core's temperature rules", async () => {
    await seed();
    expect((await setModels(BLOG, { maxTokens: 9000 })).body.error).toBe("settings.maxTokens must be a whole number from 256 to 8192");
    expect((await setModels(BLOG, { temperature: 2.5 })).body.error).toBe("settings.temperature must be a number from 0 to 2");
    expect((await setModels(BLOG, { idleTimeoutMs: 500 })).body.error).toContain("from 1000 to 600000");
    expect((await setModels(BLOG, { chain: ["gpt", "gpt"] })).body.error).toBe("settings.chain lists gpt twice");
    expect((await setModels(BLOG, { chain: ["mistral"] })).body.error).toBe("This installation doesn't offer mistral.");
    expect((await call("POST", "/api/model-settings", { scope: BLOG, settings: { retries: 2 } })).body.error).toBe(
      "settings.retries is not a model setting",
    );
    expect((await setModels(BLOG, { chain: ["claude-opus-4-7"], temperature: 0.3 })).status).toBe(400);
    expect((await setModels(BLOG, { chain: ["claude-opus-4-7"], temperature: null })).status).toBe(200);
  });

  it("refuses layers that don't exist or a deleted source", async () => {
    await seed();
    expect((await setModels(at("nope", "global"), { maxTokens: 1024 })).body.error).toBe("There's no project nope");
    expect((await setModels(at("blog", "fr-FR"), { maxTokens: 1024 })).body.error).toBe("blog doesn't use fr-FR");
    expect((await setModels(at("blog", "global", "docs"), { maxTokens: 1024 })).body.error).toBe("blog has no source docs");
    await draft({ kind: "project", value: project("blog", ["de-DE", "ja-JP"], { sources: [SOURCES[0]!] }) });
    await publishAll();
    expect((await setModels(MOBILE, { maxTokens: 1024 })).status).toBe(400);
  });

  it("rejects an edit that breaks a child layer's chain, with what breaks and how to fix it", async () => {
    await seed();
    await setModels(MOBILE, { chain: ["gpt", "llama"] });
    const refused = await setModels(BLOG, { allowed: ["deepseek", "gpt"] });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toContain(
      "blog · Mobile app · de-DE uses the chain set on blog · Mobile app, but Llama isn't allowed there. Change the chain on blog · Mobile app to allowed models, or keep Llama allowed.",
    );
    expect(refused.body.breaks).toEqual([
      { view: MOBILE_DE, problem: "not-allowed", models: ["llama"], from: MOBILE },
      { view: at("blog", "ja-JP", "mobile"), problem: "not-allowed", models: ["llama"], from: MOBILE },
      { view: at("blog", "en", "mobile"), problem: "not-allowed", models: ["llama"], from: MOBILE },
    ]);
    expect((await stateOf()).modelSettings.map((r) => r.scope)).toEqual([MOBILE]);
  });

  it("refuses an edit made from an older view of the layer", async () => {
    await seed();
    await setModels(BLOG, { maxTokens: 1024 });
    const stale = await setModels(BLOG, { maxTokens: 2048 }, 0);
    expect(stale.status).toBe(409);
    expect(stale.body.error).toContain("since you loaded them");
    expect((await setModels(BLOG, { maxTokens: 2048 }, 1)).status).toBe(200);
  });

  it("lets only one of two changes read from the same state write, even on different layers", async () => {
    await seed();
    // Another settings change lands after this one read the change counter.
    const racing: SqlDatabase = {
      all: async (sql, params) => {
        const rows = await db.all(sql, params);
        if (sql.includes("FROM model_setting_changes"))
          await db.batch([
            {
              sql: "INSERT INTO model_setting_changes (number, publish) SELECT COALESCE(MAX(number), 0) + 1, 0 FROM model_setting_changes",
            },
          ]);
        return rows;
      },
      batch: (statements) => db.batch(statements),
    };
    start(racing);
    const raced = await setModels(MOBILE, { chain: ["gpt"] });
    expect(raced.status).toBe(409);
    expect(raced.body.error).toMatch(/same time/);
    start();
    expect((await stateOf()).modelSettings).toEqual([]);
  });

  it.each([
    ["project", at("www", "global"), () => call("POST", "/api/drafts", { items: [{ ref: "project:www", after: null }] })],
    ["source", MOBILE, () => draft({ kind: "project", value: project("blog", ["de-DE", "ja-JP"], { sources: [SOURCES[0]!] }) })],
  ] as const)("never writes settings for a %s a publish deleted after the change was checked", async (_, target, deletion) => {
    await seed();
    // The publish deleting it lands after the settings change read the publish number and the workspace.
    let raced = false;
    const racing: SqlDatabase = {
      all: async (sql, params) => {
        const rows = await db.all(sql, params);
        if (!raced && sql.includes("FROM retired_sources")) {
          raced = true;
          start(db);
          await deletion();
          expect((await publishAll()).status).toBe(200);
          start(racing);
        }
        return rows;
      },
      batch: (statements) => db.batch(statements),
    };
    start(racing);
    const refused = await setModels(target, { chain: ["gpt"] }, 0);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatch(/same time/);
    expect(raced).toBe(true);
    start();
    expect((await stateOf()).modelSettings).toEqual([]);
  });

  it("gives grants for a deleted project or source no say over model settings", async () => {
    await seed();
    await setGrants([
      { project: "www", source: "*", locale: "*" },
      { project: "blog", source: "mobile", locale: "*" },
    ]);
    await call("POST", "/api/drafts", { items: [{ ref: "project:www", after: null }] });
    await draft({ kind: "project", value: project("blog", ["de-DE", "ja-JP"], { sources: [SOURCES[0]!] }) });
    expect((await publishAll()).status).toBe(200);
    user = EDITOR;
    for (const target of [at("www", "global"), at("www", "de-DE"), MOBILE, MOBILE_DE]) {
      expect((await setModels(target, { maxTokens: 1024 }, 0)).status).toBe(403);
      expect((await setModels(target, null, 0)).status).toBe(403);
    }
  });

  it("drops the settings of a deleted project or source in the publish that deletes it", async () => {
    await seed();
    await setModels(MOBILE, { maxTokens: 1024 });
    await setModels(at("www", "global"), { maxTokens: 2048 });
    await setModels(BLOG, { maxTokens: 4096 });
    await draft({ kind: "project", value: project("blog", ["de-DE", "ja-JP"], { sources: [SOURCES[0]!] }) });
    await call("POST", "/api/drafts", { items: [{ ref: "project:www", after: null }] });
    expect((await publishAll()).status).toBe(200);
    expect((await stateOf()).modelSettings.map((r) => r.scope)).toEqual([BLOG]);
  });

  it("doesn't block a publish that breaks a view: the view shows up broken instead", async () => {
    await seed();
    await setModels(at("www", "global"), { maxTokens: 1024 });
    await setModels(BLOG, { chain: ["gpt"] });
    await draft({ kind: "project", value: project("www", ["de-DE", "fr-FR"]) });
    await publishAll();
    await setModels(at("shared", "fr-FR"), { allowed: ["deepseek"] });
    await draft({ kind: "project", value: project("blog", ["de-DE", "ja-JP", "fr-FR"], { sources: SOURCES }) });
    expect((await publishAll()).status).toBe(200);
    const state = await stateOf();
    const resolve = () =>
      resolveModelSettings({
        catalog: state.models!,
        settings: state.modelSettings,
        workspace: state.workspace,
        project: "blog",
        source: "default",
        locale: "fr-FR",
      });
    expect(resolve).toThrow(`Model "gpt" in the chain set on blog isn't allowed for source "default" in project "blog"`);
  });

  it("deletes a removed locale's rows in the publish that removes it, counted in its preview", async () => {
    await seed();
    const BLOG_JA = at("blog", "ja-JP");
    const MOBILE_JA = at("blog", "ja-JP", "mobile");
    for (const scope of [BLOG_DE, MOBILE_DE, BLOG_JA, MOBILE_JA, SHARED_DE, at("www", "de-DE")])
      expect((await setModels(scope, { maxTokens: 1024 })).status).toBe(200);
    // Only Mobile app drops de-DE: the project's de-DE row stays.
    await draft({
      kind: "project",
      value: project("blog", ["de-DE", "ja-JP"], { sources: [SOURCES[0]!, { ...SOURCES[1]!, locales: ["ja-JP"] }] }),
    });
    expect((await preview()).impact?.modelSettings.map((r) => r.scope)).toEqual([MOBILE_DE]);
    expect((await publishAll()).status).toBe(200);
    expect((await stateOf()).modelSettings.map((r) => r.scope)).toEqual([BLOG_DE, BLOG_JA, MOBILE_JA, SHARED_DE, at("www", "de-DE")]);
    // The project drops ja-JP: its rows go from every source.
    await draft({ kind: "project", value: project("blog", ["de-DE"], { sources: SOURCES }) });
    expect((await preview()).impact?.modelSettings.map((r) => r.scope)).toEqual([BLOG_JA, MOBILE_JA]);
    expect((await publishAll()).status).toBe(200);
    expect((await stateOf()).modelSettings.map((r) => r.scope)).toEqual([BLOG_DE, SHARED_DE, at("www", "de-DE")]);
    // Re-added, the locale starts with no settings, and a layer that was never stored still needs to be live.
    await draft({ kind: "project", value: project("blog", ["de-DE", "ja-JP"], { sources: SOURCES }) });
    expect((await publishAll()).status).toBe(200);
    expect(await revisionAt(BLOG_JA)).toBe(0);
    expect((await setModels(at("blog", "fr-FR"), null)).status).toBe(400);
  });

  it("keeps a shared locale's settings when no project uses it any more, which can then only be reset", async () => {
    await seed();
    const SHARED_JA = at("shared", "ja-JP");
    await setModels(SHARED_JA, { maxTokens: 1024 });
    await draft({ kind: "project", value: project("blog", ["de-DE"], { sources: SOURCES }) });
    expect((await preview()).impact?.modelSettings).toEqual([]);
    expect((await publishAll()).status).toBe(200);
    expect((await stateOf()).modelSettings.map((r) => r.scope)).toEqual([SHARED_JA]);
    expect((await setModels(SHARED_JA, { maxTokens: 512 })).status).toBe(400);
    user = EDITOR;
    expect((await setModels(SHARED_JA, null)).status).toBe(403);
    user = ADMIN;
    expect((await setModels(SHARED_JA, null)).status).toBe(200);
    expect((await stateOf()).modelSettings).toEqual([]);
  });

  it("asks again when model settings in a removal change after its preview, and deletes nothing unseen", async () => {
    await seed();
    await setModels(MOBILE_DE, { maxTokens: 1024 });
    await draft({ kind: "project", value: project("blog", ["de-DE", "ja-JP"], { sources: [SOURCES[0]!] }) });
    const seen = await preview();
    expect(seen.impact?.modelSettings.map((r) => r.scope)).toEqual([MOBILE_DE]);
    const edits: [Scope, ModelSettings][] = [
      [MOBILE_DE, { maxTokens: 2048 }],
      [MOBILE, { chain: ["gpt"] }],
    ];
    for (const [scope, settings] of edits) {
      expect((await setModels(scope, settings)).status).toBe(200);
      const stale = await publishAll(seen.fingerprint);
      expect(stale.status).toBe(409);
      expect(stale.body.error).toMatch(/What this removes changed/);
    }
    expect((await stateOf()).modelSettings.map((r) => r.scope)).toEqual([MOBILE_DE, MOBILE]);
    expect((await publishAll()).status).toBe(200);
    expect((await stateOf()).modelSettings).toEqual([]);
  });

  it("writes nothing when a model setting in a removal changes while it publishes", async () => {
    await seed();
    await setModels(MOBILE_DE, { maxTokens: 1024 });
    await draft({ kind: "project", value: project("blog", ["de-DE", "ja-JP"], { sources: [SOURCES[0]!] }) });
    const { fingerprint } = await preview();
    const { drafts } = await stateOf();
    // The settings change lands after the publish read the settings, before it writes.
    let raced = false;
    const racing: SqlDatabase = {
      all: async (sql, params) => {
        const rows = await db.all(sql, params);
        if (!raced && sql.includes("FROM model_settings")) {
          raced = true;
          start(db);
          expect((await setModels(MOBILE_DE, { maxTokens: 2048 })).status).toBe(200);
          start(racing);
        }
        return rows;
      },
      batch: (statements) => db.batch(statements),
    };
    start(racing);
    const refused = await call("POST", "/api/publish", { drafts, note: "", fingerprint });
    expect(raced).toBe(true);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatch(/changed while this was being published/);
    start();
    const state = await stateOf();
    expect(state.modelSettings).toEqual([{ scope: MOBILE_DE, settings: { maxTokens: 2048 }, revision: 2 }]);
    expect(state.workspace.projects.blog?.sources).toEqual(SOURCES);
  });

  it("never lets a service account's key or machine identity change model settings, whatever its grants", async () => {
    await seed();
    const created = await call("POST", "/api/service-accounts", {
      name: "CI",
      grants: [{ project: "*", source: "*", locale: "*", permissions: ["translate", "glossary:read", "glossary:draft", "usage:read"] }],
      key: { name: "CI key" },
    });
    expect(created.status).toBe(200);
    const machine: MachineIdentity = { machine: "e367826f93b8d71185e03fe518aff3b4.access" };
    const linked = await call("POST", `/api/service-accounts/${String(created.body.id)}/identities`, {
      name: "Deploy",
      subject: machine.machine,
    });
    expect(linked.status).toBe(200);
    const asAccount = async (path: string, headers: Record<string, string>) => {
      const response = await app.fetch(
        new Request(`https://constellation.test${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify({ scope: GLOBAL, settings: { maxTokens: 1024 }, revision: 0 }),
        }),
      );
      return response.status;
    };
    // 404 on the machine path shows the credential was accepted; the people's path refuses it.
    user = null;
    const key = { authorization: `Bearer ${(created.body.key as { secret: string }).secret}` };
    expect(await asAccount("/api/model-settings", key)).toBe(401);
    expect(await asAccount("/api/v1/model-settings", key)).toBe(404);
    user = machine;
    expect(await asAccount("/api/model-settings", {})).toBe(401);
    expect(await asAccount("/api/v1/model-settings", {})).toBe(404);
    user = ADMIN;
    expect((await stateOf()).modelSettings).toEqual([]);
    expect((await stateOf()).events.some((e) => e.type === "models")).toBe(false);
  });

  it("answers 400 when the deployment configures no models", async () => {
    start(db, null);
    await seed();
    expect((await stateOf()).models).toBeNull();
    expect((await setModels(BLOG, { maxTokens: 1024 })).body.error).toBe("This installation has no models configured");
  });

  it("refuses a bad deployment config at startup", () => {
    expect(() => start(db, { available: [] })).toThrow("available must list at least one model");
  });

  it("resetting a layer with no row writes nothing and logs no event", async () => {
    await seed();
    const before = await stateOf();
    const reset = await setModels(BLOG, null);
    expect(reset.status).toBe(200);
    const after = reset.body as unknown as ConstellationState;
    expect(after.modelSettings).toEqual([]);
    expect(after.events).toEqual(before.events);
  });

  it("resetting then setting again restarts at revision 0, and an old view of the reset layer is stale", async () => {
    await seed();
    await setModels(BLOG, { maxTokens: 1024 });
    const old = await revisionAt(BLOG);
    expect((await setModels(BLOG, null, old)).status).toBe(200);
    expect(await revisionAt(BLOG)).toBe(0);
    expect((await setModels(BLOG, { maxTokens: 2048 }, old)).status).toBe(409);
    expect((await setModels(BLOG, { maxTokens: 2048 }, 0)).status).toBe(200);
    expect(await revisionAt(BLOG)).toBeGreaterThan(old);
  });

  it("checks limit boundaries, whole tokens and the shape of the body", async () => {
    await seed();
    const error = async (settings: unknown) =>
      (await call("POST", "/api/model-settings", { scope: BLOG, settings, revision: await revisionAt(BLOG) })).status;
    expect(await error({ maxTokens: 255 })).toBe(400);
    expect(await error({ maxTokens: 8193 })).toBe(400);
    expect(await error({ maxTokens: 1000.5 })).toBe(400);
    expect(await error({ maxTokens: "4096" })).toBe(400);
    expect(await error({ temperature: 2.0001 })).toBe(400);
    expect(await error({ temperature: -1 })).toBe(400);
    expect(await error({ maxTokens: null })).toBe(400);
    expect(await error({ chain: [] })).toBe(400);
    expect(await error({ allowed: [] })).toBe(400);
    expect(await error({ chain: "gpt" })).toBe(400);
    expect(await error({ allowed: ["gpt", "gpt"] })).toBe(400);
    expect(await error("x")).toBe(400);
    expect(await error([])).toBe(400);
    expect(await error(undefined)).toBe(400);
    expect(await error({ maxTokens: 256, temperature: 0 })).toBe(200);
    expect(await error({ maxTokens: 8192, temperature: 2, timeoutMs: 600_000 })).toBe(200);
    for (const revision of [-1, 1.5, "1"])
      expect((await call("POST", "/api/model-settings", { scope: GLOBAL, settings: null, revision })).status).toBe(400);
    expect((await call("POST", "/api/model-settings", { settings: null })).status).toBe(400);
  });

  it("an empty settings object stores a row that sets nothing", async () => {
    await seed();
    expect((await setModels(BLOG, {})).status).toBe(200);
    expect((await stateOf()).modelSettings).toEqual([{ scope: BLOG, settings: {}, revision: 1 }]);
  });

  it("a locale-only grant sets that locale's layers but not the all-locales layers or other locales", async () => {
    await seed();
    await setGrants([{ project: "blog", source: "*", locale: "de-DE" }]);
    user = EDITOR;
    expect((await setModels(BLOG_DE, { chain: ["gpt"] })).status).toBe(200);
    expect((await setModels(MOBILE_DE, { maxTokens: 1024 })).status).toBe(200);
    for (const scope of [BLOG, MOBILE, at("blog", "ja-JP"), SHARED_DE, GLOBAL, at("www", "de-DE")])
      expect((await setModels(scope, { maxTokens: 1024 })).status, JSON.stringify(scope)).toBe(403);
  });

  it("refuses the shared layer of a locale no project uses, and accepts one a project uses", async () => {
    await seed();
    const unused = await setModels(at("shared", "fr-FR"), { maxTokens: 1024 });
    expect(unused.status).toBe(400);
    expect((await setModels(SHARED_DE, { maxTokens: 1024 })).status).toBe(200);
    expect((await setModels(at("shared", "ja-JP"), { maxTokens: 1024 })).status).toBe(200);
  });

  it("refuses a shared layer with a source, and a project layer for another project's source", async () => {
    await seed();
    expect((await setModels(at("shared", "global", "mobile"), { maxTokens: 1024 })).status).toBe(400);
    expect((await setModels(at("www", "global", "mobile"), { maxTokens: 1024 })).status).toBe(400);
  });

  it("lets only one of two concurrent changes land", async () => {
    await seed();
    const [one, two] = await Promise.all([setModels(BLOG, { maxTokens: 1024 }, 0), setModels(at("www", "global"), { maxTokens: 2048 }, 0)]);
    expect([one.status, two.status].sort()).toEqual([200, 409]);
    expect((await stateOf()).modelSettings).toHaveLength(1);
  });

  it("resetting a chain whose inherited replacement the layer's list disallows is refused, and the row stays", async () => {
    await seed();
    await setModels(GLOBAL, { chain: ["llama"] });
    await setModels(BLOG, { allowed: ["gpt"], chain: ["gpt"] });
    const refused = await setModels(BLOG, { allowed: ["gpt"] });
    expect(refused.status).toBe(409);
    expect(refused.body.breaks).toHaveLength(6);
    const blog = (await stateOf()).modelSettings.find((r) => JSON.stringify(r.scope) === JSON.stringify(BLOG));
    expect(blog?.settings).toEqual({ allowed: ["gpt"], chain: ["gpt"] });
  });

  it("a person without a grant is refused, even for a layer nobody uses", async () => {
    await seed();
    user = EDITOR;
    expect((await setModels(BLOG, { maxTokens: 1024 })).status).toBe(403);
    expect((await setModels(at("shared", "fr-FR"), { maxTokens: 1024 })).status).toBe(403);
  });
});

describe("model settings in a removal", () => {
  const dropMobileDe = () =>
    draft({
      kind: "project",
      value: project("blog", ["de-DE", "ja-JP"], { sources: [SOURCES[0]!, { ...SOURCES[1]!, locales: ["ja-JP"] }] }),
    });

  it("needs a new confirmation to approve a removal request once a model setting inside it changed", async () => {
    await seed();
    await setModels(MOBILE_DE, { maxTokens: 1024 });
    await dropMobileDe();
    user = EDITOR;
    const asked = (
      (await call("POST", "/api/requests", { refs: ["project:blog"], note: "Drop de-DE" })).body as unknown as ConstellationState
    ).requests.find((r) => r.status === "pending");
    user = ADMIN;
    await setModels(MOBILE_DE, { maxTokens: 2048 });

    const stale = await call("POST", `/api/requests/${asked?.id}/approve`, { confirm: asked?.preview });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toMatch(/What this removes changed/);
    expect((await stateOf()).modelSettings.map((r) => r.scope)).toEqual([MOBILE_DE]);

    const state = await stateOf();
    const changes = ((await call("GET", `/api/requests/${asked?.id}`)).body as unknown as ApprovalRequest).changes;
    const confirm = await previewDigest(state.workspace, changes, deletionImpact(state, changes, asked?.id));
    expect(confirm).not.toBe(asked?.preview);
    expect((await call("POST", `/api/requests/${asked?.id}/approve`, { confirm })).status).toBe(200);
    expect((await stateOf()).modelSettings).toEqual([]);
  });

  it("needs publish rights on a model settings layer inside the removal, even with no entries there", async () => {
    await seed();
    await setModels(MOBILE_DE, { maxTokens: 1024 });
    await dropMobileDe();
    const { impact, fingerprint, refs } = await preview();
    expect(impact?.entries).toEqual([]);
    expect(impact?.requires).toEqual([MOBILE_DE]);

    // Enough for the project's own settings, but not for Mobile app's de-DE layer.
    await setGrants([{ project: "blog", source: "*", locale: "global" }]);
    user = EDITOR;
    const refused = await call("POST", "/api/publish", { refs, note: "", fingerprint });
    expect(refused.status).toBe(403);
    expect(refused.body.error).toMatch(/blog:mobile:de-DE/);
    user = ADMIN;
    expect((await stateOf()).modelSettings.map((r) => r.scope)).toEqual([MOBILE_DE]);

    await setGrants([
      { project: "blog", source: "*", locale: "global" },
      { project: "blog", source: "mobile", locale: "de-DE" },
    ]);
    // The grant now lies inside the removal, so the preview lists it and its fingerprint moves.
    const regranted = await preview();
    expect(regranted.fingerprint).not.toBe(fingerprint);
    user = EDITOR;
    expect((await call("POST", "/api/publish", { refs, note: "", fingerprint: regranted.fingerprint })).status).toBe(200);
    user = ADMIN;
    expect((await stateOf()).modelSettings).toEqual([]);
  });

  it("confirms a removal whose model settings are on revision 10, where a text key would sort 10 beside 1", async () => {
    await seed();
    for (let i = 0; i < 10; i++) await setModels(MOBILE_DE, { maxTokens: 1000 + i });
    expect(await revisionAt(MOBILE_DE)).toBe(10);
    await dropMobileDe();
    expect((await publishAll()).status).toBe(200);
    expect((await stateOf()).modelSettings).toEqual([]);
  });
});

describe("the removal guard's keys and scopes in SQL", () => {
  it("builds the same model settings key as modelSettingsKey, for every revision length", async () => {
    const rows = [1, 2, 9, 10, 11, 100, 12345].map((revision, i) => ({
      scope: at(`p${i}`, i % 3 ? "de-DE" : "global", i % 2 ? "mobile" : "all"),
      settings: { maxTokens: 1024 },
      revision,
    }));
    rows.push({ scope: at("blog", "ja-JP"), settings: { maxTokens: 512 }, revision: 1 });
    await migrate(db);
    await db.batch(rows.map(saveModelSettings));
    const keyed = await db.all(
      "SELECT m.project, m.source, m.locale, m.project || char(10) || m.source || char(10) || m.locale || char(10) || m.revision AS k FROM model_settings AS m",
    );
    const stored = await loadModelSettings(db);
    expect(keyed).toHaveLength(rows.length);
    for (const row of stored) {
      const sqlKey = keyed.find(
        (k) => k.project === row.scope.project && k.source === row.scope.source && k.locale === row.scope.locale,
      )?.k;
      expect(sqlKey).toBe(modelSettingsKey(row));
    }
  });
});
