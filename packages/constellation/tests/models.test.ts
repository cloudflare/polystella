import { describe, expect, it } from "vitest";

import {
  ALL_LOCALES,
  type DeploymentModels,
  type LayerModelSettings,
  MAX_MAX_TOKENS,
  MAX_TEMPERATURE,
  MAX_TIMEOUT_MS,
  type ModelSettings,
  ModelSettingsError,
  type Scope,
  checkModelSettingsEdit,
  chainText,
  describeBreak,
  effectiveModelSettings,
  ignoredSettings,
  modelCatalog,
  modelSettingsBreaks,
  modelSettingsSummary,
  resolveModelSettings,
} from "../src/index.js";
import { BLOG, BLOG_DE, GLOBAL, SHARED_DE, at, project, workspace } from "./fixtures.js";

const DEPLOYMENT: DeploymentModels = {
  available: [
    { id: "deepseek", label: "DeepSeek", price: { inputPerMillion: 0.27, outputPerMillion: 1.1 } },
    { id: "gpt", label: "GPT" },
    { id: "llama" },
    { id: "claude-opus-4-7", label: "Claude" },
  ],
  limits: { maxTokens: 8192, temperature: 1 },
};
const catalog = modelCatalog(DEPLOYMENT);
const MOBILE = at("blog", ALL_LOCALES, "mobile");
const MOBILE_DE = at("blog", "de-DE", "mobile");
const ws = workspace({
  projects: {
    blog: project("blog", ["de-DE", "ja-JP"], {
      sources: [
        { id: "default", name: "Default" },
        { id: "mobile", name: "Mobile" },
      ],
    }),
    www: project("www", ["de-DE"]),
  },
});
const row = (scope: Scope, settings: ModelSettings, revision = 1): LayerModelSettings => ({ scope, settings, revision });
const resolve = (settings: LayerModelSettings[], view: Partial<Scope> = {}, request = {}) =>
  resolveModelSettings({ catalog, settings, workspace: ws, project: "blog", source: "mobile", locale: "de-DE", ...view, request });
const errorOf = (run: () => unknown): ModelSettingsError => {
  try {
    run();
  } catch (error) {
    if (error instanceof ModelSettingsError) return error;
    throw error;
  }
  throw new Error("expected a ModelSettingsError");
};

describe("modelCatalog", () => {
  it("fills unset limits with PolyStella's ceilings", () => {
    expect(modelCatalog({ available: [{ id: "a" }] }).limits).toEqual({
      maxTokens: MAX_MAX_TOKENS,
      temperature: MAX_TEMPERATURE,
      timeoutMs: MAX_TIMEOUT_MS,
      firstTokenTimeoutMs: MAX_TIMEOUT_MS,
      idleTimeoutMs: MAX_TIMEOUT_MS,
    });
    expect(catalog.limits).toMatchObject({ maxTokens: 8192, temperature: 1 });
  });

  it.each([
    [{ available: [] }, "at least one model"],
    [{ available: [{ id: "a" }, { id: "a" }] }, "listed twice"],
    [{ available: [{ id: "" }] }, "must be a model id"],
    [{ available: [{ id: "a", price: { inputPerMillion: -1, outputPerMillion: 1 } }] }, "price inputPerMillion"],
    [{ available: [{ id: "a" }], limits: { maxTokens: 100 } }, "limits.maxTokens must be a whole number from 256"],
    [{ available: [{ id: "a" }], limits: { temperature: 3 } }, "limits.temperature must be a number from 0 to 2"],
    [{ available: [{ id: "a" }], limits: { timeoutMs: 1.5 } }, "limits.timeoutMs"],
    [{ available: [{ id: "a" }], limits: { retries: 1 } }, "limits.retries is not a limit"],
  ])("refuses a bad config %#", (config, message) => {
    expect(() => modelCatalog(config as DeploymentModels)).toThrow(message);
  });
});

describe("effective model settings", () => {
  it("allows every deployment model and defaults to the first with no settings", () => {
    expect(effectiveModelSettings(catalog, [], MOBILE_DE)).toEqual({
      allowed: ["deepseek", "gpt", "llama", "claude-opus-4-7"],
      chain: ["deepseek"],
      chainFrom: null,
      values: {},
    });
    expect(resolve([])).toEqual({ chain: ["deepseek"] });
  });

  it("narrows the allowed list at every layer and defaults to the first model still allowed", () => {
    const rows = [row(GLOBAL, { allowed: ["gpt", "llama", "deepseek"] }), row(BLOG, { allowed: ["llama", "gpt"] })];
    expect(effectiveModelSettings(catalog, rows, MOBILE_DE)).toMatchObject({ allowed: ["gpt", "llama"], chain: ["gpt"] });
  });

  it("can't widen with a lower layer: a source list only intersects the project's", () => {
    const rows = [row(BLOG, { allowed: ["gpt"] }), row(MOBILE, { allowed: ["gpt", "deepseek"] })];
    expect(effectiveModelSettings(catalog, rows, MOBILE_DE).allowed).toEqual(["gpt"]);
  });

  it("replaces the chain as a whole, the narrowest layer first and the locale within it", () => {
    const rows = [row(GLOBAL, { chain: ["deepseek", "gpt"] }), row(BLOG_DE, { chain: ["llama"] }), row(MOBILE, { chain: ["gpt"] })];
    expect(effectiveModelSettings(catalog, rows, MOBILE_DE)).toMatchObject({ chain: ["gpt"], chainFrom: MOBILE });
    expect(effectiveModelSettings(catalog, rows, at("blog", "ja-JP", "mobile")).chain).toEqual(["gpt"]);
    expect(effectiveModelSettings(catalog, rows, at("blog", "de-DE", "default"))).toMatchObject({ chain: ["llama"], chainFrom: BLOG_DE });
    expect(effectiveModelSettings(catalog, rows, at("www", "de-DE", "default")).chain).toEqual(["deepseek", "gpt"]);
  });

  it("inherits each setting from the nearest layer that sets it", () => {
    const rows = [row(GLOBAL, { maxTokens: 4096, temperature: 0.2 }), row(MOBILE_DE, { temperature: null, timeoutMs: 30_000 })];
    expect(effectiveModelSettings(catalog, rows, MOBILE_DE).values).toEqual({
      maxTokens: { value: 4096, from: GLOBAL },
      temperature: { value: null, from: MOBILE_DE },
      timeoutMs: { value: 30_000, from: MOBILE_DE },
    });
    expect(resolve(rows)).toEqual({ chain: ["deepseek"], maxTokens: 4096, timeoutMs: 30_000 });
  });

  it("ignores a stored value above a limit the deployment lowered later, using the next layer's", () => {
    const rows = [row(GLOBAL, { maxTokens: 2048 }), row(BLOG, { maxTokens: 6000, temperature: 0.9 })];
    const lowered = modelCatalog({ ...DEPLOYMENT, limits: { maxTokens: 4096, temperature: 0.5 } });
    expect(effectiveModelSettings(lowered, rows, MOBILE_DE).values).toEqual({ maxTokens: { value: 2048, from: GLOBAL } });
    expect(ignoredSettings(lowered, { maxTokens: 6000, temperature: 0.9 })).toEqual(["maxTokens", "temperature"]);
    expect(ignoredSettings(catalog, { maxTokens: 6000, temperature: 0.9 })).toEqual([]);
  });
});

describe("resolveModelSettings", () => {
  it("runs an explicit model alone, or before the rest of the chain with fallback", () => {
    const rows = [row(GLOBAL, { chain: ["deepseek", "gpt"] })];
    expect(resolve(rows, {}, { model: "llama" }).chain).toEqual(["llama"]);
    expect(resolve(rows, {}, { model: "llama", fallback: true }).chain).toEqual(["llama", "deepseek", "gpt"]);
    expect(resolve(rows, {}, { model: "gpt", fallback: true }).chain).toEqual(["gpt", "deepseek"]);
  });

  it("refuses an explicit model outside the effective list, naming it and the source, and never substitutes", () => {
    const rows = [row(MOBILE, { allowed: ["gpt"] })];
    for (const model of ["deepseek", "unknown-model"]) {
      const error = errorOf(() => resolve(rows, {}, { model, fallback: true }));
      expect(error.code).toBe("model-not-allowed");
      expect(error.message).toBe(`Model "${model}" isn't allowed for source "mobile" in project "blog"`);
    }
    expect(resolve(rows, { source: "default" }, { model: "deepseek" }).chain).toEqual(["deepseek"]);
  });

  it("checks every fallback against the effective list", () => {
    const rows = [row(GLOBAL, { chain: ["gpt", "llama"] }), row(MOBILE, { allowed: ["gpt", "deepseek"] })];
    expect(errorOf(() => resolve(rows)).message).toBe(
      `Model "llama" in the chain set on Global isn't allowed for source "mobile" in project "blog"`,
    );
    expect(errorOf(() => resolve(rows, {}, { model: "gpt", fallback: true })).code).toBe("model-not-allowed");
    expect(resolve(rows, {}, { model: "gpt" }).chain).toEqual(["gpt"]);
  });

  it("fails clearly when the deployment drops a model a chain names, until someone changes it", () => {
    const rows = [row(BLOG, { chain: ["deepseek", "gpt"] })];
    const dropped = modelCatalog({ available: [{ id: "deepseek" }, { id: "llama" }] });
    const error = errorOf(() =>
      resolveModelSettings({ catalog: dropped, settings: rows, workspace: ws, project: "blog", source: "default", locale: "de-DE" }),
    );
    expect(error.code).toBe("model-unavailable");
    expect(error.message).toContain(`Model "gpt" in the chain set on blog is no longer offered`);
  });

  it("fails when nothing is allowed", () => {
    const dropped = modelCatalog({ available: [{ id: "llama" }] });
    const rows = [row(BLOG, { allowed: ["gpt"] })];
    expect(
      errorOf(() =>
        resolveModelSettings({ catalog: dropped, settings: rows, workspace: ws, project: "blog", source: "default", locale: "de-DE" }),
      ).code,
    ).toBe("no-models");
  });

  it("refuses a locale or source the project doesn't use", () => {
    expect(errorOf(() => resolve([], { locale: "fr-FR" })).code).toBe("unknown-view");
    expect(errorOf(() => resolve([], { source: "nope" })).code).toBe("unknown-view");
    expect(errorOf(() => resolve([], { project: "nope" })).code).toBe("unknown-view");
  });

  it("lets a request override settings within the deployment's limits only", () => {
    const rows = [row(GLOBAL, { maxTokens: 4096, temperature: 0.2 })];
    expect(resolve(rows, {}, { maxTokens: 8192, temperature: 0.5, idleTimeoutMs: 5000 })).toEqual({
      chain: ["deepseek"],
      maxTokens: 8192,
      temperature: 0.5,
      idleTimeoutMs: 5000,
    });
    expect(resolve(rows, {}, { temperature: null })).toEqual({ chain: ["deepseek"], maxTokens: 4096 });
    expect(errorOf(() => resolve(rows, {}, { maxTokens: 9000 })).message).toBe("maxTokens must be a whole number from 256 to 8192");
    expect(errorOf(() => resolve(rows, {}, { temperature: 1.5 })).code).toBe("limit");
    expect(errorOf(() => resolve(rows, {}, { timeoutMs: 10 })).code).toBe("limit");
  });

  it("refuses a temperature for a model Core says rejects it", () => {
    const rows = [row(GLOBAL, { temperature: 0.2 })];
    expect(errorOf(() => resolve(rows, {}, { model: "claude-opus-4-7" })).code).toBe("temperature");
    expect(errorOf(() => resolve([], {}, { model: "claude-opus-4-7", temperature: 0.3 })).code).toBe("temperature");
    expect(resolve(rows, {}, { model: "claude-opus-4-7", temperature: null })).toEqual({ chain: ["claude-opus-4-7"] });
    expect(resolve([...rows, row(MOBILE, { temperature: null })], {}, { model: "claude-opus-4-7" })).toEqual({
      chain: ["claude-opus-4-7"],
    });
  });
});

describe("checkModelSettingsEdit", () => {
  it("accepts an edit within what the layers below allow", () => {
    const rows = [row(GLOBAL, { allowed: ["deepseek", "gpt"] })];
    expect(checkModelSettingsEdit(catalog, ws, rows, BLOG, { allowed: ["gpt"], chain: ["gpt"], maxTokens: 1024 })).toMatchObject({
      problems: [],
      breaks: [],
    });
  });

  it("refuses widening, an unoffered model and a chain outside the layer's own list", () => {
    const rows = [row(BLOG, { allowed: ["deepseek", "gpt"] })];
    expect(checkModelSettingsEdit(catalog, ws, rows, MOBILE, { allowed: ["gpt", "llama"] }).problems).toEqual([
      "llama can't be allowed here: a layer below doesn't allow it.",
    ]);
    expect(checkModelSettingsEdit(catalog, ws, rows, MOBILE, { chain: ["mistral"] }).problems).toEqual([
      "This installation doesn't offer mistral.",
    ]);
    expect(checkModelSettingsEdit(catalog, ws, rows, MOBILE, { allowed: ["gpt"], chain: ["deepseek"] }).problems).toEqual([
      "The chain uses DeepSeek, which this layer doesn't allow.",
    ]);
    expect(checkModelSettingsEdit(catalog, ws, rows, MOBILE, { allowed: [], chain: [] }).problems).toHaveLength(2);
  });

  it("refuses a temperature the layer's own chain can't take", () => {
    expect(checkModelSettingsEdit(catalog, ws, [], BLOG, { chain: ["claude-opus-4-7"], temperature: 0.4 }).problems).toEqual([
      "Claude doesn't accept a temperature. Remove the temperature, or that model from the chain.",
    ]);
  });

  it("rejects an edit that breaks a child layer's chain, with a preview of what breaks and how to fix it", () => {
    const rows = [row(MOBILE, { chain: ["gpt", "llama"] })];
    const edit = checkModelSettingsEdit(catalog, ws, rows, BLOG, { allowed: ["deepseek", "gpt"] });
    expect(edit.problems).toEqual([]);
    expect(edit.breaks).toEqual([
      { view: MOBILE_DE, problem: "not-allowed", models: ["llama"], from: MOBILE },
      { view: at("blog", "ja-JP", "mobile"), problem: "not-allowed", models: ["llama"], from: MOBILE },
    ]);
    // The chain comes from a narrower layer than the edit, so the fix is there.
    expect(describeBreak(catalog, ws, edit.breaks[0]!, BLOG)).toBe(
      "blog · Mobile · de-DE uses the chain set on blog · Mobile, but llama isn't allowed there. Change the chain on blog · Mobile to allowed models, or keep llama allowed.",
    );
    // A chain from a broader layer can be overridden on the edited one.
    const fromGlobal = checkModelSettingsEdit(catalog, ws, [row(GLOBAL, { chain: ["llama"] })], MOBILE, { allowed: ["gpt"] });
    expect(describeBreak(catalog, ws, fromGlobal.breaks[0]!, MOBILE)).toContain("Change the chain on blog · Mobile to allowed models");
    expect(describeBreak(catalog, ws, fromGlobal.breaks[0]!)).toContain("Change the chain on Global to allowed models");
  });

  it("rejects a temperature that would reach a child's chain that refuses it", () => {
    const rows = [row(BLOG_DE, { chain: ["claude-opus-4-7"] })];
    const edit = checkModelSettingsEdit(catalog, ws, rows, SHARED_DE, { temperature: 0.3 });
    expect(edit.breaks.map((b) => [b.view, b.problem, b.from])).toEqual([
      [at("blog", "de-DE", "default"), "temperature", SHARED_DE],
      [MOBILE_DE, "temperature", SHARED_DE],
    ]);
    expect(describeBreak(catalog, ws, edit.breaks[0]!, SHARED_DE)).toBe(
      "blog · Default · de-DE uses the temperature set on Shared · de-DE, but Claude doesn't accept a temperature. Choose to send no temperature on blog · Default · de-DE, or remove Claude from its chain.",
    );
    expect(
      checkModelSettingsEdit(catalog, ws, [row(BLOG_DE, { chain: ["claude-opus-4-7"], temperature: null })], SHARED_DE, {
        temperature: 0.3,
      }).breaks,
    ).toEqual([]);
  });

  it("doesn't let breaks the deployment caused block an unrelated edit, but shows them", () => {
    const rows = [row(MOBILE, { chain: ["gpt"] })];
    const dropped = modelCatalog({ available: [{ id: "deepseek" }, { id: "llama" }] });
    expect(modelSettingsBreaks(dropped, ws, rows)).toEqual([
      { view: MOBILE_DE, problem: "unavailable", models: ["gpt"], from: MOBILE },
      { view: at("blog", "ja-JP", "mobile"), problem: "unavailable", models: ["gpt"], from: MOBILE },
    ]);
    expect(checkModelSettingsEdit(dropped, ws, rows, BLOG, { maxTokens: 1024 })).toMatchObject({ problems: [], breaks: [] });
    expect(checkModelSettingsEdit(dropped, ws, rows, MOBILE, { chain: ["llama"] }).breaks).toEqual([]);
  });

  it("reports a view left with no models", () => {
    const rows = [row(MOBILE, { allowed: ["gpt"] })];
    const dropped = modelCatalog({ available: [{ id: "deepseek" }] });
    expect(modelSettingsBreaks(dropped, ws, rows).map((b) => b.problem)).toEqual(["no-models", "no-models"]);
  });

  it("finds a view a publish broke: a new locale brings an inherited chain and a narrower list together", () => {
    const rows = [row(at("shared", "fr-FR"), { allowed: ["deepseek"] }), row(BLOG, { chain: ["gpt"] })];
    const withFrench = workspace({ projects: { ...ws.projects, www: project("www", ["de-DE", "fr-FR"]) } });
    expect(modelSettingsBreaks(catalog, withFrench, rows)).toEqual([]);
    const blogFrench = workspace({
      projects: { ...withFrench.projects, blog: { ...ws.projects.blog!, locales: ["de-DE", "ja-JP", "fr-FR"] } },
    });
    expect(modelSettingsBreaks(catalog, blogFrench, rows)).toEqual([
      { view: at("blog", "fr-FR", "default"), problem: "not-allowed", models: ["gpt"], from: BLOG },
      { view: at("blog", "fr-FR", "mobile"), problem: "not-allowed", models: ["gpt"], from: BLOG },
    ]);
  });
});

describe("text", () => {
  it("joins a chain with 'then' and summarises a layer", () => {
    expect(chainText(catalog, ["deepseek", "gpt", "llama"])).toBe("DeepSeek, then GPT, then llama");
    expect(
      modelSettingsSummary(catalog, { chain: ["deepseek"], allowed: ["deepseek", "gpt"], temperature: null, idleTimeoutMs: 15_000 }),
    ).toBe("Chain: DeepSeek · Allowed: DeepSeek, GPT · Temperature model's default · Idle timeout 15 s");
    expect(modelSettingsSummary(catalog, {})).toBe("");
    expect(modelSettingsSummary(catalog, { timeoutMs: 90_000, firstTokenTimeoutMs: 20_000, maxTokens: 512 })).toBe(
      "Max output tokens 512 · Total timeout 90 s · First-token timeout 20 s",
    );
  });
});
