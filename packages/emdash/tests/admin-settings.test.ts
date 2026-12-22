import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  ModelSettingInputs,
  modelSettingInputsError,
  temperatureError,
  timeoutError,
} from "../src/admin/components/ModelSettingInputs/ModelSettingInputs.js";
import { AiFlagStatusView } from "../src/admin/panels/AiFlagStatus.js";
import { maxTokensError } from "../src/admin/utils.js";
import type { AiTranslationStatus } from "../src/contracts.js";

function renderFlag(status: AiTranslationStatus, error: string | null = null): string {
  return renderToStaticMarkup(
    createElement(AiFlagStatusView, {
      status,
      working: null,
      error,
      confirmation: null,
      fieldLabel: (slug: string) => slug.toUpperCase(),
      onReview: () => {},
      onRetry: () => {},
    }),
  ).replaceAll("&#x27;", "'");
}

const flagged: AiTranslationStatus = { aiTranslated: true, aiTranslatedAt: null, model: "@cf/meta/llama", editedFields: [] };

describe("AiFlagStatusView", () => {
  it("offers Keep and Remove when edits couldn't be checked", () => {
    const html = renderFlag({ ...flagged, editedFields: null });
    expect(html).toContain("Couldn't check for edits");
    expect(html).toContain("Keep AI flag");
    expect(html).toContain("Remove flag");
    expect(html).not.toContain(">AI-translated<");
  });

  it("lists edited fields and hides Keep when nothing changed", () => {
    expect(renderFlag({ ...flagged, editedFields: ["title"] })).toContain("Changed: TITLE.");
    const calm = renderFlag(flagged);
    expect(calm).toContain("AI-translated");
    expect(calm).not.toContain("Keep AI flag");
  });

  it("keeps the badge and actions next to an error with Retry", () => {
    const html = renderFlag(flagged, "Network down");
    expect(html).toContain("Remove flag");
    expect(html).toContain("Network down");
    expect(html).toContain("Retry");
  });
});

describe("AiFlagStatusView visibility", () => {
  it("renders nothing visible without a flag, and still shows errors and confirmations", () => {
    const hidden = renderFlag({ ...flagged, aiTranslated: false });
    expect(hidden).toContain("display:none");
    expect(hidden).not.toContain("Remove flag");
    expect(renderFlag({ ...flagged, aiTranslated: false }, "Boom")).not.toContain("display:none");
  });
});

describe("maxTokensError", () => {
  it("accepts empty and in-range whole numbers only", () => {
    expect([null, 256, 131_072].map((value) => maxTokensError(value, 131_072))).toEqual([undefined, undefined, undefined]);
    for (const value of [255, 131_073, 0, -256, 1000.5, Number.NaN, Number.POSITIVE_INFINITY])
      expect(maxTokensError(value, 131_072)).toMatch(/whole number/);
  });
});

describe("model setting inputs", () => {
  const limits = { maxTokens: 20_000, temperature: 1, timeoutMs: 300_000, firstTokenTimeoutMs: 120_000, idleTimeoutMs: 60_000 };
  const none = { temperature: null, timeoutMs: null, firstTokenTimeoutMs: null, idleTimeoutMs: null };

  it("checks the max output tokens against the deployment's limit", () => {
    expect(maxTokensError(20_000, 20_000)).toBeUndefined();
    expect(maxTokensError(20_001, 20_000)).toBe("Enter a whole number from 256 to 20,000, or leave it empty.");
  });

  it("accepts empty values and values inside the limits only", () => {
    expect(modelSettingInputsError(none, limits)).toBeUndefined();
    expect(modelSettingInputsError({}, limits)).toBeUndefined();
    expect(
      modelSettingInputsError({ temperature: 1, timeoutMs: 1000, firstTokenTimeoutMs: 120_000, idleTimeoutMs: 60_000 }, limits),
    ).toBeUndefined();
    expect(temperatureError(1.1, limits)).toBe("Enter a number from 0 to 1, or leave it empty.");
    expect(temperatureError(-0.5, limits)).toBeDefined();
    expect(temperatureError(Number.NaN, limits)).toBeDefined();
    expect(timeoutError(999, 300_000)).toBe("Enter a whole number from 1,000 to 300,000, or leave it empty.");
    expect(timeoutError(1500.5, 300_000)).toBeDefined();
    expect(modelSettingInputsError({ idleTimeoutMs: 60_001 }, limits)).toContain("60,000");
  });

  it("shows each setting with its default as the placeholder, and flags a value above the limit", () => {
    const html = renderToStaticMarkup(
      createElement(ModelSettingInputs, {
        value: { ...none, temperature: 1.5, timeoutMs: 90_000 },
        defaults: { temperature: null, timeoutMs: 200_000, firstTokenTimeoutMs: 60_000, idleTimeoutMs: 30_000 },
        limits,
        disabled: false,
        onChange: () => {},
      }),
    );
    for (const label of ["Temperature", "Reply timeout (ms)", "First token timeout (ms)", "Idle timeout (ms)"])
      expect(html).toContain(label);
    expect(html).toContain('placeholder="Model default"');
    expect(html).toContain('placeholder="Default (60,000)"');
    expect(html).toContain('value="90000"');
    expect(html).toContain("Enter a number from 0 to 1, or leave it empty.");
  });
});
