import { describe, expect, it } from "vitest";

import { modelCatalog } from "../../src/index.js";
import { formOf, move, priceText, settingsOf } from "./models";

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
});
