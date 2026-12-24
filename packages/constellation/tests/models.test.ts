import { DEFAULT_MAX_PROMPT_TOKENS } from "@cloudflare/polystella-core";
import { describe, expect, it } from "vitest";

import {
  ALL_LOCALES,
  type DeploymentModels,
  type LayerModelSettings,
  MAX_MAX_TOKENS,
  MAX_TEMPERATURE,
  MAX_TIMEOUT_MS,
  type ModelSettings,
  type ModelSettingsBreak,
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
  scopeKey,
  shownBreaks,
} from "../src/index.js";
import { workersAIModels } from "../template/common/src/models.js";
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
      expect(error.message).toBe(
        model === "deepseek"
          ? `Model "deepseek" isn't allowed for source "mobile" in project "blog"`
          : `Model "unknown-model" isn't offered by this installation, so it isn't allowed for source "mobile" in project "blog"`,
      );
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
      // A request can also translate into the locale the content is written in.
      { view: at("blog", "en", "mobile"), problem: "not-allowed", models: ["llama"], from: MOBILE },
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
      { view: at("blog", "en", "mobile"), problem: "unavailable", models: ["gpt"], from: MOBILE },
    ]);
    expect(checkModelSettingsEdit(dropped, ws, rows, BLOG, { maxTokens: 1024 })).toMatchObject({ problems: [], breaks: [] });
    expect(checkModelSettingsEdit(dropped, ws, rows, MOBILE, { chain: ["llama"] }).breaks).toEqual([]);
  });

  it("doesn't let leftovers stored on the same layer block an unrelated edit to it", () => {
    const dropped = modelCatalog({ available: [{ id: "deepseek" }, { id: "llama" }] });
    const rows = [row(BLOG, { allowed: ["deepseek", "gpt", "llama"], chain: ["deepseek", "llama"] })];
    expect(checkModelSettingsEdit(dropped, ws, rows, BLOG, { ...rows[0]!.settings, maxTokens: 1024 })).toMatchObject({
      problems: [],
      breaks: [],
    });
    // Adding a dropped model is still refused, and so is widening past a lower layer that narrowed since.
    expect(
      checkModelSettingsEdit(dropped, ws, [row(BLOG, { allowed: ["deepseek"] })], BLOG, { allowed: ["deepseek", "gpt"] }).problems,
    ).toEqual(["This installation doesn't offer gpt."]);
    const narrowed = [row(GLOBAL, { allowed: ["deepseek"] }), row(BLOG, { allowed: ["deepseek", "llama"] })];
    expect(checkModelSettingsEdit(dropped, ws, narrowed, BLOG, { allowed: ["deepseek", "llama"], maxTokens: 512 }).problems).toEqual([]);
    expect(checkModelSettingsEdit(catalog, ws, narrowed, BLOG, { allowed: ["deepseek", "llama", "gpt"] }).problems).toEqual([
      "GPT can't be allowed here: a layer below doesn't allow it.",
    ]);
  });

  it("refuses narrowing a layer's own list away from its stored chain, even when every view overrides that chain", () => {
    const rows = [
      row(BLOG, { chain: ["gpt"], allowed: ["deepseek", "gpt"] }),
      row(at("blog", ALL_LOCALES, "default"), { chain: ["deepseek"] }),
      row(MOBILE, { chain: ["deepseek"] }),
    ];
    expect(checkModelSettingsEdit(catalog, ws, rows, BLOG, { chain: ["gpt"], allowed: ["deepseek"] }).problems).toEqual([
      "The chain uses GPT, which this layer doesn't allow.",
    ]);
  });

  it("lets a broken chain be repaired a step at a time or reordered, but not broken further", () => {
    // Blog allows only deepseek, so Global's chain of gpt and llama fails on every blog view.
    const rows = [row(GLOBAL, { chain: ["gpt", "llama", "deepseek"] }), row(BLOG, { allowed: ["deepseek"] })];
    expect(checkModelSettingsEdit(catalog, ws, rows, GLOBAL, { chain: ["llama", "deepseek"] }).breaks).toEqual([]);
    expect(checkModelSettingsEdit(catalog, ws, rows, GLOBAL, { chain: ["deepseek", "llama", "gpt"] }).breaks).toEqual([]);
    const worse = checkModelSettingsEdit(catalog, ws, rows, GLOBAL, { chain: ["gpt", "llama", "claude-opus-4-7", "deepseek"] }).breaks;
    expect(worse.length).toBeGreaterThan(0);
    expect(worse.every((b) => b.models.includes("claude-opus-4-7"))).toBe(true);
  });

  it("doesn't count a view that already had no allowed model as newly broken by a broader chain", () => {
    const dropped = modelCatalog({ available: [{ id: "deepseek" }, { id: "gpt" }] });
    const rows = [row(MOBILE, { allowed: ["llama"] })];
    expect(modelSettingsBreaks(dropped, ws, rows).map((b) => b.problem)).toEqual(["no-models", "no-models", "no-models"]);
    expect(checkModelSettingsEdit(dropped, ws, rows, GLOBAL, { chain: ["gpt"] }).breaks).toEqual([]);
    const withChain = [...rows, row(GLOBAL, { chain: ["gpt"] })];
    expect(checkModelSettingsEdit(dropped, ws, withChain, GLOBAL, { chain: ["deepseek"] }).breaks).toEqual([]);
    expect(checkModelSettingsEdit(dropped, ws, [], BLOG, { allowed: ["llama"] }).problems).not.toEqual([]);
    expect(checkModelSettingsEdit(dropped, ws, [], MOBILE, { allowed: ["gpt"], chain: ["gpt"] }).breaks).toEqual([]);
    // Leaving a view with no allowed model is still new.
    expect(checkModelSettingsEdit(dropped, ws, [row(MOBILE, { allowed: ["gpt"] })], BLOG, { allowed: ["deepseek"] }).breaks).not.toEqual(
      [],
    );
  });

  it("lets a view with no allowed model fix its list first, still failing until the chain is fixed too", () => {
    const dropped = modelCatalog({ available: [{ id: "deepseek" }, { id: "gpt" }] });
    const rows = [row(MOBILE, { allowed: ["llama"] }), row(GLOBAL, { chain: ["gpt"] })];
    const listOnly = checkModelSettingsEdit(dropped, ws, rows, MOBILE, { allowed: ["deepseek"] });
    expect(listOnly).toMatchObject({ problems: [], breaks: [] });
    expect(modelSettingsBreaks(dropped, ws, listOnly.rows).map((b) => [b.problem, b.models])).toEqual([
      ["not-allowed", ["gpt"]],
      ["not-allowed", ["gpt"]],
      ["not-allowed", ["gpt"]],
    ]);
    const both = checkModelSettingsEdit(dropped, ws, rows, MOBILE, { allowed: ["deepseek"], chain: ["deepseek"] });
    expect(modelSettingsBreaks(dropped, ws, both.rows)).toEqual([]);
  });

  it("reports a view left with no models", () => {
    const rows = [row(MOBILE, { allowed: ["gpt"] })];
    const dropped = modelCatalog({ available: [{ id: "deepseek" }] });
    expect(modelSettingsBreaks(dropped, ws, rows).map((b) => b.problem)).toEqual(["no-models", "no-models", "no-models"]);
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

describe("edge cases", () => {
  it.each([null, [], "models", 5])("modelCatalog refuses non-object input %#", (input) => {
    expect(() => modelCatalog(input as unknown as DeploymentModels)).toThrow("available must list at least one model");
  });

  it("modelCatalog refuses non-object limits, null limit values and a non-object model entry", () => {
    expect(() => modelCatalog({ available: [{ id: "a" }], limits: "x" as never })).toThrow("limits must be an object");
    expect(() => modelCatalog({ available: [{ id: "a" }], limits: { maxTokens: null as never } })).toThrow("limits.maxTokens");
    expect(() => modelCatalog({ available: ["a" as never] })).toThrow("available[0].id");
    expect(() => modelCatalog({ available: [{ id: "a", label: " " }] })).toThrow("label");
  });

  it("accepts limits exactly at the floor and ceiling and refuses just outside", () => {
    const ok = modelCatalog({ available: [{ id: "a" }], limits: { maxTokens: 256, temperature: 0, timeoutMs: 1000 } });
    expect(ok.limits).toMatchObject({ maxTokens: 256, temperature: 0, timeoutMs: 1000 });
    expect(
      modelCatalog({ available: [{ id: "a" }], limits: { maxTokens: MAX_MAX_TOKENS, idleTimeoutMs: MAX_TIMEOUT_MS } }).limits.maxTokens,
    ).toBe(MAX_MAX_TOKENS);
    for (const limits of [
      { maxTokens: 255 },
      { maxTokens: MAX_MAX_TOKENS + 1 },
      { temperature: -0.1 },
      { temperature: Number.NaN },
      { idleTimeoutMs: 999 },
    ])
      expect(() => modelCatalog({ available: [{ id: "a" }], limits })).toThrow("limits.");
  });

  it("resolves values on the limit boundaries and refuses just outside, including non-integers", () => {
    expect(resolve([], {}, { maxTokens: 256, temperature: 0 })).toEqual({ chain: ["deepseek"], maxTokens: 256, temperature: 0 });
    expect(resolve([], {}, { maxTokens: 8192, temperature: 1, timeoutMs: 1000 })).toMatchObject({ maxTokens: 8192, temperature: 1 });
    for (const request of [
      { maxTokens: 255 },
      { maxTokens: 8193 },
      { maxTokens: 1000.5 },
      { maxTokens: Number.NaN },
      { maxTokens: Number.POSITIVE_INFINITY },
      { temperature: -0.01 },
      { temperature: 1.01 },
      { timeoutMs: 999 },
      { idleTimeoutMs: MAX_TIMEOUT_MS + 1 },
      { firstTokenTimeoutMs: 1500.5 },
      { maxTokens: "4096" as unknown as number },
    ])
      expect(errorOf(() => resolve([], {}, request)).code, JSON.stringify(request)).toBe("limit");
  });

  it("treats a temperature of 0 as a real temperature for a model that refuses one", () => {
    expect(errorOf(() => resolve([row(GLOBAL, { temperature: 0 })], {}, { model: "claude-opus-4-7" })).code).toBe("temperature");
    const sonnet = modelCatalog({ available: [{ id: "claude-3-5-sonnet-20241022" }] });
    expect(
      resolveModelSettings({
        catalog: sonnet,
        settings: [],
        workspace: ws,
        project: "blog",
        source: "default",
        locale: "de-DE",
        request: { temperature: 0.3 },
      }),
    ).toEqual({ chain: ["claude-3-5-sonnet-20241022"], temperature: 0.3 });
  });

  it("falls back to the next layer when a stored temperature or timeout is over a lowered limit, and keeps null", () => {
    const lowered = modelCatalog({ ...DEPLOYMENT, limits: { temperature: 0.5, timeoutMs: 5000 } });
    const rows = [row(GLOBAL, { temperature: 0.4, timeoutMs: 4000 }), row(BLOG, { temperature: 0.9, timeoutMs: 9000 })];
    expect(effectiveModelSettings(lowered, rows, MOBILE_DE).values).toEqual({
      temperature: { value: 0.4, from: GLOBAL },
      timeoutMs: { value: 4000, from: GLOBAL },
    });
    expect(ignoredSettings(lowered, { temperature: null, timeoutMs: 5000, maxTokens: 255 })).toEqual(["maxTokens"]);
  });

  it("keeps an explicit model last in the chain first with fallback, without duplicating it", () => {
    const rows = [row(GLOBAL, { chain: ["deepseek", "gpt", "llama"] })];
    expect(resolve(rows, {}, { model: "llama", fallback: true }).chain).toEqual(["llama", "deepseek", "gpt"]);
    expect(resolve(rows, {}, { model: "deepseek", fallback: true }).chain).toEqual(["deepseek", "gpt", "llama"]);
    // Without a model, true changes nothing and false leaves only the first.
    expect(resolve(rows, {}, { fallback: true }).chain).toEqual(["deepseek", "gpt", "llama"]);
    expect(resolve(rows, {}, { fallback: false }).chain).toEqual(["deepseek"]);
  });

  it("checks fallbacks even when the explicit model is fine, and never lets the explicit model hide an unavailable chain model", () => {
    const rows = [row(GLOBAL, { chain: ["gpt", "llama"] })];
    const dropped = modelCatalog({ available: [{ id: "deepseek" }, { id: "gpt" }] });
    const run = (request: object) =>
      resolveModelSettings({
        catalog: dropped,
        settings: rows,
        workspace: ws,
        project: "blog",
        source: "default",
        locale: "de-DE",
        request,
      });
    expect(errorOf(() => run({ model: "deepseek", fallback: true })).code).toBe("model-unavailable");
    expect(run({ model: "deepseek" }).chain).toEqual(["deepseek"]);
    expect(errorOf(() => run({ model: "llama" })).code).toBe("model-not-allowed");
  });

  it("an empty request and an undefined request behave the same", () => {
    expect(resolve([], {}, undefined)).toEqual(resolve([], {}, {}));
  });

  it("a locale layer beats all-locales within the same scope, and a source layer beats the project locale layer", () => {
    const rows = [row(BLOG, { chain: ["gpt"] }), row(BLOG_DE, { chain: ["llama"] }), row(MOBILE, { chain: ["deepseek"] })];
    expect(effectiveModelSettings(catalog, [rows[0]!, rows[1]!], at("blog", "de-DE", "default")).chain).toEqual(["llama"]);
    expect(effectiveModelSettings(catalog, rows, MOBILE_DE)).toMatchObject({ chain: ["deepseek"], chainFrom: MOBILE });
    expect(
      effectiveModelSettings(catalog, [row(MOBILE, { chain: ["deepseek"] }), row(MOBILE_DE, { chain: ["gpt"] })], MOBILE_DE).chain,
    ).toEqual(["gpt"]);
    expect(effectiveModelSettings(catalog, [row(BLOG, { chain: ["gpt"] })], at("blog", "ja-JP", "default")).chain).toEqual(["gpt"]);
  });

  it("a layer's own view (not a full view) sees only itself and the layers below", () => {
    const rows = [row(GLOBAL, { allowed: ["gpt"] }), row(MOBILE, { allowed: ["gpt", "llama"] })];
    expect(effectiveModelSettings(catalog, rows, GLOBAL).allowed).toEqual(["gpt"]);
    expect(effectiveModelSettings(catalog, rows, BLOG).allowed).toEqual(["gpt"]);
  });
});

describe("checkModelSettingsEdit edge cases", () => {
  it("resetting a layer with no row changes nothing and breaks nothing", () => {
    const edit = checkModelSettingsEdit(catalog, ws, [], BLOG, null);
    expect(edit).toEqual({ problems: [], breaks: [], rows: [] });
  });

  it("resetting a layer can break a view that relied on it, and reports only the new breaks", () => {
    const rows = [row(BLOG, { allowed: ["gpt", "llama"] }), row(GLOBAL, { chain: ["llama"] })];
    expect(checkModelSettingsEdit(catalog, ws, rows, GLOBAL, null).breaks).toEqual([]);
    const gone = checkModelSettingsEdit(catalog, ws, [row(BLOG, { allowed: ["gpt"] }), row(GLOBAL, { chain: ["gpt"] })], BLOG, null);
    expect(gone.breaks).toEqual([]);
    expect(gone.rows.map((r) => r.scope)).toEqual([GLOBAL]);
    // Resetting Blog lets Global's temperature reach a chain that refuses it.
    const refusing = [
      row(GLOBAL, { temperature: 0.2, allowed: ["claude-opus-4-7"] }),
      row(BLOG, { chain: ["claude-opus-4-7"], temperature: null }),
    ];
    const reset = checkModelSettingsEdit(catalog, ws, refusing, BLOG, null);
    expect(reset.breaks.length).toBeGreaterThan(0);
    expect(reset.breaks.every((b) => b.view.project === "blog" && b.problem === "temperature")).toBe(true);
    expect(reset.rows.map((r) => r.scope)).toEqual([GLOBAL]);
  });

  it("refuses a save that leaves a view with no allowed model even when its chain was already failing", () => {
    const dropped = modelCatalog({ available: [{ id: "deepseek" }, { id: "llama" }] });
    const rows = [row(BLOG, { chain: ["gpt"] }), row(MOBILE, { allowed: ["deepseek"] })];
    expect(
      modelSettingsBreaks(dropped, ws, rows)
        .filter((b) => b.view.source === "mobile")
        .map((b) => b.problem),
    ).toEqual(["unavailable", "unavailable", "unavailable"]);
    const breaks = checkModelSettingsEdit(dropped, ws, rows, BLOG, { chain: ["gpt"], allowed: ["llama"] }).breaks;
    expect(breaks.filter((b) => b.problem === "no-models").map((b) => b.view.locale)).toEqual(["de-DE", "ja-JP", "en"]);
  });

  it("still refuses a temperature reaching a view that has no allowed model", () => {
    const dropped = modelCatalog({ available: [{ id: "deepseek" }, { id: "claude-opus-4-7" }] });
    const rows = [row(MOBILE, { allowed: ["llama"], chain: ["claude-opus-4-7"] })];
    const breaks = checkModelSettingsEdit(dropped, ws, rows, GLOBAL, { temperature: 0.3 }).breaks;
    expect(breaks.map((b) => [b.view.source, b.problem])).toEqual([
      ["mobile", "temperature"],
      ["mobile", "temperature"],
      ["mobile", "temperature"],
    ]);
  });

  it("blames only the allowed lists that leave a view no model", () => {
    const dropped = modelCatalog({ available: [{ id: "deepseek" }, { id: "gpt" }, { id: "claude-opus-4-7" }] });
    const blamed = (rows: LayerModelSettings[]) =>
      modelSettingsBreaks(dropped, ws, rows).find((b) => scopeKey(b.view) === scopeKey(MOBILE_DE))?.excludedBy;
    // Global leaves Claude out and Shared · de-DE nothing, but only the project's list allows no model that is offered.
    const others = [row(GLOBAL, { allowed: ["deepseek", "gpt"] }), row(SHARED_DE, { allowed: ["deepseek", "gpt", "claude-opus-4-7"] })];
    expect(blamed([...others, row(BLOG, { allowed: ["llama"] })])).toEqual([BLOG]);
    expect(blamed([row(BLOG, { allowed: ["llama"] }), row(GLOBAL, { allowed: ["llama"] })])).toEqual([GLOBAL, BLOG]);
    // Each allows a model, but not the same one.
    expect(blamed([row(MOBILE, { allowed: ["gpt"] }), row(BLOG_DE, { allowed: ["deepseek"] })])).toEqual([BLOG_DE, MOBILE]);
  });

  it("tells about a view with no allowed model once, not also about its chain", () => {
    const dropped = modelCatalog({ available: [{ id: "deepseek" }, { id: "gpt" }] });
    const all = modelSettingsBreaks(dropped, ws, [row(MOBILE, { allowed: ["llama"], chain: ["gpt"] })]);
    expect(all.map((b) => b.problem)).toEqual(["no-models", "not-allowed", "no-models", "not-allowed", "no-models", "not-allowed"]);
    expect(shownBreaks(all).map((b) => b.problem)).toEqual(["no-models", "no-models", "no-models"]);
  });

  it("lets an unrelated edit save once a lower layer stops excluding a stored chain model the layer had already narrowed away", () => {
    const rows = [
      row(BLOG, { allowed: ["gpt"], chain: ["deepseek", "gpt"] }),
      row(at("blog", ALL_LOCALES, "default"), { chain: ["gpt"] }),
      row(MOBILE, { chain: ["gpt"] }),
    ];
    expect(
      checkModelSettingsEdit(catalog, ws, rows, BLOG, { allowed: ["gpt"], chain: ["deepseek", "gpt"], maxTokens: 1024 }).problems,
    ).toEqual([]);
  });

  it("refuses an empty chain or empty allowed list, and an unoffered model in either", () => {
    expect(checkModelSettingsEdit(catalog, ws, [], BLOG, { chain: [] }).problems).toEqual([
      "A chain needs at least one model, or inherit the chain.",
    ]);
    expect(checkModelSettingsEdit(catalog, ws, [], BLOG, { allowed: [] }).problems).toContain(
      "Allow at least one model, or inherit the allowed models.",
    );
    expect(checkModelSettingsEdit(catalog, ws, [], BLOG, { allowed: ["mistral"] }).problems).toEqual([
      "This installation doesn't offer mistral.",
    ]);
  });

  it("allows temperature null with a chain that refuses temperatures, and an inherited chain is checked too", () => {
    expect(checkModelSettingsEdit(catalog, ws, [], BLOG, { chain: ["claude-opus-4-7"], temperature: null }).problems).toEqual([]);
    const rows = [row(GLOBAL, { chain: ["claude-opus-4-7"] })];
    expect(checkModelSettingsEdit(catalog, ws, rows, BLOG, { temperature: 0 }).problems).toHaveLength(1);
  });

  it("an allowed list the chain below is outside of breaks the views that inherit that chain", () => {
    const rows = [row(GLOBAL, { chain: ["llama"] })];
    const edit = checkModelSettingsEdit(catalog, ws, rows, BLOG, { allowed: ["gpt"] });
    expect(edit.breaks.map((b) => [b.problem, b.models, b.from])).toHaveLength(6);
    expect(edit.breaks.map((b) => [b.problem, b.from])).toEqual(Array(6).fill(["not-allowed", GLOBAL]));
    expect(edit.problems).toEqual([]);
  });
});

describe("describeBreak wording", () => {
  it("fixes a chain from a broader layer on the edited (narrower) layer, and a chain from a narrower layer on that layer", () => {
    const broad = { view: MOBILE_DE, problem: "not-allowed", models: ["llama"], from: GLOBAL } satisfies ModelSettingsBreak;
    expect(describeBreak(catalog, ws, broad, MOBILE)).toContain("Change the chain on blog · Mobile to allowed models");
    expect(describeBreak(catalog, ws, broad, BLOG)).toContain("Change the chain on blog to allowed models");
    // an edit on the same layer as the chain, or on a layer unrelated to it, can't be where the fix goes
    const narrow = { view: MOBILE_DE, problem: "not-allowed", models: ["llama"], from: MOBILE } satisfies ModelSettingsBreak;
    expect(describeBreak(catalog, ws, narrow, MOBILE)).toContain("Change the chain on blog · Mobile to allowed");
    expect(describeBreak(catalog, ws, narrow, GLOBAL)).toContain("Change the chain on blog · Mobile to allowed");
    expect(describeBreak(catalog, ws, narrow)).toContain("Change the chain on blog · Mobile to allowed");
  });

  it("words no-models, unavailable and a chain from the deployment", () => {
    const none = { view: MOBILE_DE, problem: "no-models", models: [], from: null } satisfies ModelSettingsBreak;
    expect(describeBreak(catalog, ws, { ...none, excludedBy: [GLOBAL, BLOG, MOBILE] })).toBe(
      "blog · Mobile · de-DE has no model left to use: every model is excluded by the allowed lists on Global, blog and blog · Mobile. Change or reset those lists, broadest first, until a model is left.",
    );
    // No project uses this shared locale, so its list can only be reset.
    expect(describeBreak(catalog, ws, { ...none, excludedBy: [at("shared", "en")] })).toContain(
      "by the allowed list on Shared · en. Reset that list until a model is left.",
    );
    expect(describeBreak(catalog, ws, none)).toBe("blog · Mobile · de-DE has no model to use: this installation offers none.");
    expect(describeBreak(catalog, ws, { view: MOBILE_DE, problem: "unavailable", models: ["gpt", "llama"], from: null })).toBe(
      "blog · Mobile · de-DE uses the chain set on the deployment, but this installation no longer offers GPT, llama. Change that chain.",
    );
  });

  it("sends the temperature fix to the edited layer only when it is narrower than the temperature's layer", () => {
    const b = { view: MOBILE_DE, problem: "temperature", models: ["claude-opus-4-7"], from: BLOG } satisfies ModelSettingsBreak;
    expect(describeBreak(catalog, ws, b, MOBILE)).toContain("send no temperature on blog · Mobile,");
    expect(describeBreak(catalog, ws, b, BLOG)).toContain("send no temperature on blog · Mobile · de-DE,");
    expect(describeBreak(catalog, ws, b, GLOBAL)).toContain("send no temperature on blog · Mobile · de-DE,");
    expect(describeBreak(catalog, ws, b)).toContain("send no temperature on blog · Mobile · de-DE,");
  });

  it("never sends a fix to a shared locale no project uses, whose settings can only be reset", () => {
    const [view, unused] = [at("blog", "en", "mobile"), at("shared", "en")];
    const temperature = { view, problem: "temperature", models: ["claude-opus-4-7"], from: GLOBAL } satisfies ModelSettingsBreak;
    const chain = { view, problem: "not-allowed", models: ["llama"], from: GLOBAL } satisfies ModelSettingsBreak;
    expect(describeBreak(catalog, ws, temperature, unused)).toContain("send no temperature on blog · Mobile,");
    expect(describeBreak(catalog, ws, chain, unused)).toContain("Change the chain on Global to allowed models");
  });
});

describe("the generated apps' Workers AI models", () => {
  it("start with Llama 3.3, whose 24,000 tokens hold Core's longest prompt and the longest reply a setting may ask for", () => {
    const catalog = modelCatalog(workersAIModels);
    expect(catalog.available[0]?.id).toBe("@cf/meta/llama-3.3-70b-instruct-fp8-fast");
    expect(DEFAULT_MAX_PROMPT_TOKENS + catalog.limits.maxTokens).toBeLessThan(24_000);
  });
});
