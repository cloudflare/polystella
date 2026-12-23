import { describe, expect, it } from "vitest";

import { ALL_LOCALES, ALL_SOURCES, SHARED, type Workspace, modelCatalog } from "../../src/index.js";
import { formOf, ignoredWarnings, move, priceText, settingsOf, unpickableRows } from "./models";

const { limits } = modelCatalog({ available: [{ id: "a" }], limits: { maxTokens: 8192, temperature: 1 } });

describe("model settings form", () => {
  it("round-trips settings, showing timeouts in seconds", () => {
    const settings = { chain: ["a", "b"], allowed: ["a", "b"], maxTokens: 4096, temperature: 0.2, timeoutMs: 90_000, idleTimeoutMs: 1500 };
    const form = formOf(settings);
    expect(form.fields).toEqual({ maxTokens: "4096", temperature: "0.2", timeoutMs: "90", firstTokenTimeoutMs: "", idleTimeoutMs: "1.5" });
    expect(settingsOf(form, limits)).toEqual({ settings });
  });

  it("inherits empty fields and lists, and keeps 'no temperature' apart from inheriting", () => {
    expect(settingsOf(formOf(undefined), limits)).toEqual({ settings: {} });
    const form = formOf({ temperature: null });
    expect(form.noTemperature).toBe(true);
    expect(settingsOf({ ...form, fields: { ...form.fields, temperature: "0.5" } }, limits)).toEqual({ settings: { temperature: null } });
  });

  it("names the first value outside the deployment's limits", () => {
    const base = formOf(undefined);
    const withField = (key: keyof typeof base.fields, value: string) =>
      settingsOf({ ...base, fields: { ...base.fields, [key]: value } }, limits);
    expect(withField("maxTokens", "9000")).toEqual({ error: "Max output tokens must be a whole number from 256 to 8192." });
    expect(withField("maxTokens", "1000.5")).toHaveProperty("error");
    expect(withField("temperature", "1.5")).toEqual({ error: "Temperature must be a number from 0 to 1." });
    expect(withField("idleTimeoutMs", "0.5")).toEqual({ error: "Idle timeout must be from 1 to 600 seconds." });
    expect(withField("timeoutMs", "abc")).toHaveProperty("error");
  });
});

describe("helpers", () => {
  it("shows a list price only when the deployment gives one", () => {
    expect(priceText({ inputPerMillion: 0.27, outputPerMillion: 1.1 })).toBe("$0.27 in · $1.10 out per million tokens");
    expect(priceText({ inputPerMillion: 0.0375, outputPerMillion: 2 })).toBe("$0.0375 in · $2.00 out per million tokens");
    expect(priceText(undefined)).toBeNull();
  });

  it("moves a chain entry up or down, staying inside the list", () => {
    expect(move(["a", "b", "c"], 1, -1)).toEqual(["b", "a", "c"]);
    expect(move(["a", "b", "c"], 1, 1)).toEqual(["a", "c", "b"]);
    expect(move(["a", "b"], 0, -1)).toEqual(["a", "b"]);
  });

  it("handles seconds with fractions, whitespace, and the floor", () => {
    const base = formOf(undefined);
    const withField = (key: keyof typeof base.fields, value: string) =>
      settingsOf({ ...base, fields: { ...base.fields, [key]: value } }, limits);
    expect(withField("timeoutMs", " 1.5 ")).toEqual({ settings: { timeoutMs: 1500 } });
    expect(withField("timeoutMs", "1")).toEqual({ settings: { timeoutMs: 1000 } });
    expect(withField("timeoutMs", "600")).toEqual({ settings: { timeoutMs: 600_000 } });
    expect(withField("timeoutMs", "0.999")).toHaveProperty("error");
    expect(withField("timeoutMs", "601")).toEqual({ error: "Total timeout must be from 1 to 600 seconds." });
    expect(withField("firstTokenTimeoutMs", "-5")).toEqual({ error: "First-token timeout must be from 1 to 600 seconds." });
    expect(withField("firstTokenTimeoutMs", "Infinity")).toHaveProperty("error");
    expect(withField("maxTokens", "255")).toHaveProperty("error");
    expect(withField("maxTokens", "256")).toEqual({ settings: { maxTokens: 256 } });
    expect(withField("maxTokens", "8192")).toEqual({ settings: { maxTokens: 8192 } });
    expect(withField("maxTokens", "   ")).toEqual({ settings: {} });
  });

  it("temperature 0 and the limit itself are valid, and 0 survives a round trip", () => {
    const base = formOf({ temperature: 0 });
    expect(base.fields.temperature).toBe("0");
    expect(base.noTemperature).toBe(false);
    expect(settingsOf(base, limits)).toEqual({ settings: { temperature: 0 } });
    expect(settingsOf({ ...base, fields: { ...base.fields, temperature: "1" } }, limits)).toEqual({ settings: { temperature: 1 } });
  });

  it("'no temperature' wins even over an invalid typed temperature", () => {
    const base = formOf({ temperature: null });
    expect(settingsOf({ ...base, fields: { ...base.fields, temperature: "99" } }, limits)).toEqual({ settings: { temperature: null } });
  });

  it("keeps an empty chain or list as written (the server refuses it)", () => {
    expect(settingsOf({ ...formOf(undefined), chain: [], allowed: [] }, limits)).toEqual({ settings: { chain: [], allowed: [] } });
  });

  it("prices: zero, tiny and long fractions", () => {
    expect(priceText({ inputPerMillion: 0, outputPerMillion: 0 })).toBe("$0.00 in · $0.00 out per million tokens");
    expect(priceText({ inputPerMillion: 15, outputPerMillion: 75 })).toBe("$15.00 in · $75.00 out per million tokens");
    expect(priceText({ inputPerMillion: 0.123456, outputPerMillion: 1 })).toBe("$0.1235 in · $1.00 out per million tokens");
  });

  it("move leaves the original untouched and handles one-item and end positions", () => {
    const list = ["a", "b", "c"];
    move(list, 0, 1);
    expect(list).toEqual(["a", "b", "c"]);
    expect(move(["a"], 0, 1)).toEqual(["a"]);
    expect(move(list, 2, 1)).toEqual(["a", "b", "c"]);
    expect(move(list, 2, -1)).toEqual(["a", "c", "b"]);
  });
});

describe("ignored-value warnings", () => {
  it("warns about values above the limit in the setting's units, but not on layers no longer live", () => {
    const catalog = modelCatalog({ available: [{ id: "a" }], limits: { timeoutMs: 60_000 } });
    const ws: Workspace = { projects: {}, rules: [], dnt: [], terms: [], readmes: [], markers: [], inflections: [] };
    const at = (locale: string) => ({ project: SHARED, locale, source: ALL_SOURCES });
    const rows = [
      { scope: at(ALL_LOCALES), settings: { timeoutMs: 90_000 }, revision: 1 },
      { scope: at("de-DE"), settings: { timeoutMs: 90_000 }, revision: 2 },
    ];
    expect(ignoredWarnings(catalog, ws, rows)).toEqual([
      "Global: Total timeout 90 s is above this installation's limit of 60 s, so the next layer's value applies.",
    ]);
  });
});

describe("stored settings the pickers can't select", () => {
  it("lists a removed locale's rows and a lone default source's, not pickable ones", () => {
    const project = (id: string, locales: string[], sources: string[]) => ({
      id,
      name: id,
      locales,
      sourceLocale: "en-US",
      useShared: { rules: true, dnt: true, terms: true },
      sources: sources.map((s) => ({ id: s, name: s })),
    });
    const draft: Workspace = {
      projects: { blog: project("blog", ["de-DE"], ["default"]), www: project("www", ["de-DE"], ["default", "app", "docs"]) },
      rules: [],
      dnt: [],
      terms: [],
      readmes: [],
      markers: [],
      inflections: [],
    };
    const row = (project: string, locale: string, source: string = ALL_SOURCES) => ({
      scope: { project, locale, source },
      settings: {},
      revision: 1,
    });
    const rows = [
      row(SHARED, ALL_LOCALES),
      row(SHARED, "fr-FR"),
      row("blog", "de-DE"),
      row("blog", ALL_LOCALES, "default"),
      row("www", "de-DE", "app"),
      row("www", "fr-FR"),
      row("www", "de-DE", "removed"),
    ];
    expect(unpickableRows(draft, rows).map((r) => r.scope)).toEqual([rows[1]!.scope, rows[3]!.scope, rows[5]!.scope, rows[6]!.scope]);
    // The picker shows a lone source written in another language, so its row can be picked.
    const french = { ...draft.projects.blog!, sources: [{ id: "default", name: "default", sourceLocale: "fr-FR" }] };
    expect(unpickableRows({ ...draft, projects: { ...draft.projects, blog: french } }, rows)).not.toContain(rows[3]);
  });
});
