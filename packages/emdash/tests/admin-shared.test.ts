import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { ErrorMessage } from "../src/admin/components/ErrorMessage/ErrorMessage.js";
import { LocalePicker } from "../src/admin/components/LocalePicker/LocalePicker.js";
import { UsageTooltip } from "../src/admin/components/PageHeader/PageHeader.js";
import { TranslationProgress } from "../src/admin/components/TranslationProgress/TranslationProgress.js";
import { usageTooltipText } from "../src/admin/utils.js";
import { blockSections, pickCount, setPickedKeys } from "../src/admin/block-sections.js";
import { TranslationDebugView } from "../src/admin/components/TranslationDebugView/TranslationDebugView.js";
import {
  addTranslationUsage,
  mergePickedBlocks,
  type TranslationDebugAttempt,
  type TranslationDebugTrace,
  type TranslationUsage,
} from "../src/contracts.js";

const attempt = (overrides: Partial<TranslationDebugAttempt>): TranslationDebugAttempt => ({
  attempt: 1,
  durationMs: 1200,
  systemPrompt: "SYSTEM TEXT",
  userPrompt: "USER TEXT",
  response: null,
  translations: null,
  error: null,
  ...overrides,
});

const trace: TranslationDebugTrace = {
  id: "debug-1",
  operation: "content",
  provider: "workers-ai-binding",
  model: "model-a",
  requestInput: null,
  maxOutputTokens: 8192,
  inputTokenBudget: 4000,
  maxSegmentsPerBatch: null,
  sourceLocale: "en",
  targetLocale: "fr",
  batchCount: 1,
  providerCallCount: 2,
  durationMs: 2500,
  error: null,
  validationIssues: [],
  batches: [
    {
      batch: 1,
      segmentCount: 2,
      segmentIds: ["a", "b"],
      segmentLabels: ["title", "body"],
      sourceCharacters: 120,
      estimatedInputTokens: 900,
      attempts: [attempt({ error: "Bad JSON" }), attempt({ attempt: 2, response: "{}", translations: { a: "Bonjour" } })],
    },
  ],
};

describe("shared admin components", () => {
  it("announces errors", () => {
    expect(renderToStaticMarkup(createElement(ErrorMessage, null, "Nope"))).toContain('role="alert"');
  });

  it("lists debug facts as labelled values and shows the last attempt's prompts in tabs", () => {
    const html = renderToStaticMarkup(createElement(TranslationDebugView, { trace, onDismiss: () => {} }));

    expect(html).toContain("<dt");
    expect(html).toContain("Diagnostic ID");
    expect(html).not.toContain(" | ");
    expect(html).toContain("Attempt 1 (failed)");
    expect(html).toContain("Attempt 2");
    expect(html).toContain('role="tabpanel"');
    expect(html).toContain("SYSTEM TEXT");
    expect(html).toContain("Parsed");
    expect(html).not.toContain(">Error<");
  });

  it("explains a collapsed locale count only when a tooltip is given", () => {
    const picker = (value: string[], valueTooltip?: string) =>
      renderToStaticMarkup(
        createElement(LocalePicker, {
          legend: "Target locales",
          options: value.map((locale) => ({ locale, label: locale.toUpperCase() })),
          value,
          disabled: false,
          onChange: () => {},
          valueTooltip,
        }),
      );

    expect(picker(["fr", "de", "es", "it"], "Every locale at least one entry is missing.")).toContain('data-base-ui-tooltip-trigger=""');
    expect(picker(["fr", "de", "es", "it"])).not.toContain("data-base-ui-tooltip-trigger");
    // Two locales are named instead of counted, so there is nothing to explain.
    expect(picker(["fr", "de"], "Every locale at least one entry is missing.")).not.toContain("data-base-ui-tooltip-trigger");
  });
});

describe("token usage tooltips", () => {
  const usage: TranslationUsage = {
    calls: 3,
    inputTokens: 12_400,
    cachedInputTokens: 2_000,
    outputTokens: 3_100,
    reasoningTokens: 800,
    unreportedCalls: 0,
    estimatedCostUsd: 0.003_14,
  };

  it("puts tokens first, then the list-price estimate", () => {
    expect(usageTooltipText(usage)).toBe("15,500 tokens: 12,400 in (2,000 cached), 3,100 out (800 reasoning). Cost estimate: $0.0031.");
    expect(usageTooltipText({ ...usage, cachedInputTokens: 0, reasoningTokens: 0, estimatedCostUsd: 1.234 })).toBe(
      "15,500 tokens: 12,400 in, 3,100 out. Cost estimate: $1.23.",
    );
    expect(usageTooltipText({ ...usage, estimatedCostUsd: 0 })).toContain("Cost estimate: $0.00.");
  });

  it("says when the price is unknown and which calls reported nothing", () => {
    const { estimatedCostUsd: _cost, ...unpriced } = usage;
    expect(usageTooltipText({ ...unpriced, unreportedCalls: 1 })).toBe(
      "15,500 tokens: 12,400 in (2,000 cached), 3,100 out (800 reasoning). Cost estimate: unknown, a model used has no list price. 1 call reported no token counts and isn't included.",
    );
    const silent = { calls: 2, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0, unreportedCalls: 2 };
    expect(usageTooltipText(silent)).toBe("The model didn't report token counts, so usage and cost are unknown.");
  });

  it("adds usages, and drops the cost once a side used tokens without a price", () => {
    const { estimatedCostUsd: _cost, ...unpriced } = usage;
    expect(addTranslationUsage(usage, usage)).toMatchObject({ calls: 6, inputTokens: 24_800, estimatedCostUsd: 0.006_28 });
    expect(addTranslationUsage(usage, unpriced)).not.toHaveProperty("estimatedCostUsd");
    expect(addTranslationUsage(undefined, usage)).toBe(usage);
  });

  it("formats sub-cent costs to two significant digits and larger ones to cents", () => {
    const cost = (estimatedCostUsd: number) => usageTooltipText({ ...usage, estimatedCostUsd });
    expect(cost(0.0099)).toContain("Cost estimate: $0.0099.");
    expect(cost(0.000_31)).toContain("Cost estimate: $0.00031.");
    expect(cost(0.01)).toContain("Cost estimate: $0.01.");
    expect(cost(0.014)).toContain("Cost estimate: $0.01.");
    expect(cost(1234.5)).toContain("Cost estimate: $1,234.50.");
  });

  it("says the cost is unknown when some calls reported tokens, but not when none did", () => {
    const { estimatedCostUsd: _cost, ...unpriced } = usage;
    expect(usageTooltipText(unpriced)).toContain("Cost estimate: unknown, a model used has no list price.");
    expect(usageTooltipText({ ...unpriced, calls: 2, unreportedCalls: 2, inputTokens: 0, outputTokens: 0 })).not.toContain("Cost estimate");
  });

  it("keeps the cost when one side only has calls without token counts", () => {
    const silent = { calls: 1, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0, unreportedCalls: 1 };
    expect(addTranslationUsage(usage, silent)).toMatchObject({ calls: 4, unreportedCalls: 1, estimatedCostUsd: 0.003_14 });
    expect(addTranslationUsage(silent, usage)).toMatchObject({ calls: 4, unreportedCalls: 1, estimatedCostUsd: 0.003_14 });
    expect(addTranslationUsage(silent, silent)).not.toHaveProperty("estimatedCostUsd");
  });

  it("drops the cost when the unpriced side is the later one, and ignores a missing second usage", () => {
    const { estimatedCostUsd: _cost, ...unpriced } = usage;
    expect(addTranslationUsage(unpriced, usage)).not.toHaveProperty("estimatedCostUsd");
    expect(addTranslationUsage(usage, undefined)).toBe(usage);
    expect(addTranslationUsage(undefined, undefined)).toBeUndefined();
  });

  it("shows the finished badge by how many translations failed", () => {
    const html = (failures?: "some" | "all", percent = 100) =>
      renderToStaticMarkup(
        createElement(TranslationProgress, { percent, label: "Translate", ...(failures === undefined ? {} : { failures }) }),
      );
    expect(html()).toContain("Done</");
    expect(html(undefined, 50)).not.toContain("Done</");
    expect(html()).toContain("#1e8e3e");
    expect(html("some")).toContain("Some failed");
    expect(html("some")).toContain("--color-kumo-warning");
    expect(html("all")).toContain("Failed</");
    expect(html("all")).toContain("--color-kumo-danger");
    expect(html("all")).not.toContain("Some failed");
    // Failures show nothing, and keep the brand colour, until the run is finished.
    expect(html("all", 50)).not.toContain("Failed</");
    expect(html("all", 50)).toContain("--color-kumo-brand");
  });

  it("wraps the existing text in a focusable trigger, and leaves it plain without usage", () => {
    expect(renderToStaticMarkup(createElement(UsageTooltip, { usage, children: "3/3" }))).toMatch(
      /<button[^>]*type="button"[^>]*>3\/3<\/button>/,
    );
    expect(renderToStaticMarkup(createElement(UsageTooltip, { usage, children: "3/3" }))).toContain('aria-label="3/3. 15,500 tokens');
    expect(renderToStaticMarkup(createElement(UsageTooltip, { usage: undefined, children: "3/3" }))).toBe("3/3");
    const progress = renderToStaticMarkup(
      createElement(TranslationProgress, { percent: 100, label: "Done", detail: "2 drafts created", usage }),
    );
    expect(progress).toMatch(/<button[^>]*>2 drafts created<\/button>/);
  });

  it("shows how many style rules a batch sent, unless the glossary has none", () => {
    const render = (glossaryRules: { sent: number; total: number }) =>
      renderToStaticMarkup(
        createElement(TranslationDebugView, {
          trace: { ...trace, batches: [{ ...trace.batches[0]!, glossaryRules }] },
          onDismiss: () => {},
        }),
      );
    expect(render({ sent: 1, total: 3 })).toContain("1 of 3 style rules sent");
    expect(render({ sent: 0, total: 0 })).not.toContain("style rules sent");
  });

  it("gives a debug attempt's token counts a cost tooltip", () => {
    const priced = attempt({ providerResponse: { inputTokens: 10, outputTokens: 5 }, estimatedCostUsd: 0.000_02 });
    const html = renderToStaticMarkup(
      createElement(TranslationDebugView, {
        trace: { ...trace, batches: [{ ...trace.batches[0]!, attempts: [priced] }] },
        onDismiss: () => {},
      }),
    );
    expect(html).toMatch(/<button[^>]*>input 10 tokens · output 5 tokens<\/button>/);
  });
});

describe("mergePickedBlocks", () => {
  const block = (_key: string, text = _key) => ({ _key, text });
  const keys = (blocks: unknown[]) => blocks.map((item) => (item as { _key: string })._key);

  it("replaces a picked block in place and keeps every other target block", () => {
    const target = [block("a", "old a"), block("b", "old b"), block("only-here")];
    const merged = mergePickedBlocks(target, [block("a", "new a"), block("b", "new b")], ["a"]);
    expect(merged).toEqual([block("a", "new a"), block("b", "old b"), block("only-here")]);
    expect(target[0]).toEqual(block("a", "old a"));
  });

  it("inserts a picked block the target lacks after the nearest earlier block, or at the start", () => {
    const target = [block("b"), block("x"), block("d")];
    expect(keys(mergePickedBlocks(target, [block("a"), block("b"), block("c"), block("d")], ["a"]))).toEqual(["a", "b", "x", "d"]);
    expect(keys(mergePickedBlocks(target, [block("a"), block("b"), block("c"), block("d")], ["c"]))).toEqual(["b", "c", "x", "d"]);
    expect(keys(mergePickedBlocks(target, [block("b"), block("c"), block("e")], ["c", "e"]))).toEqual(["b", "c", "e", "x", "d"]);
  });

  it("ignores unpicked translated blocks the target lacks, and treats a non-array target as empty", () => {
    expect(keys(mergePickedBlocks([block("a")], [block("a"), block("b")], []))).toEqual(["a"]);
    expect(keys(mergePickedBlocks(undefined, [block("a"), block("b"), block("c")], ["b", "c"]))).toEqual(["b", "c"]);
    expect(mergePickedBlocks("text", [block("a")], ["a"])).toEqual([block("a")]);
  });
});

describe("blockSections", () => {
  const text = (key: string, style: string, preview = key) => ({ key, type: "block", style, preview, isNew: false });
  const shape = (blocks: Parameters<typeof blockSections>[0]) => {
    const { grouped, sections } = blockSections(blocks);
    return { grouped, sections: sections.map((section) => [section.level, section.heading, section.blocks.map(({ key }) => key)]) };
  };

  it("splits at the highest heading level, with the text before it as an intro", () => {
    expect(shape([text("p0", "normal"), text("a", "h3"), text("p1", "normal"), text("b", "h2"), text("c", "h3"), text("d", "h2")])).toEqual(
      {
        grouped: true,
        sections: [
          [null, null, ["p0", "a", "p1"]],
          ["H2", "b", ["b", "c"]],
          ["H2", "d", ["d"]],
        ],
      },
    );
  });

  it("steps down a level when only one heading has the highest level", () => {
    expect(shape([text("top", "h2"), text("p", "normal"), text("a", "h3"), text("b", "h3")]).sections).toEqual([
      ["H2", "top", ["top", "p"]],
      ["H3", "a", ["a"]],
      ["H3", "b", ["b"]],
    ]);
    expect(shape([text("p0", "normal"), text("top", "h2"), text("p1", "normal")]).sections).toEqual([
      [null, null, ["p0"]],
      ["H2", "top", ["top", "p1"]],
    ]);
  });

  it("steps down from a single h1, keeping deeper headings and non-text blocks inside their section", () => {
    const hero = { key: "hero", type: "hero", preview: "", isNew: false };
    expect(shape([text("t", "h1"), text("a", "h2"), text("x", "h3"), hero, text("b", "h2"), text("y", "h4")]).sections).toEqual([
      ["H1", "t", ["t"]],
      ["H2", "a", ["a", "x", "hero"]],
      ["H2", "b", ["b", "y"]],
    ]);
  });

  it("keeps an empty heading's text as an empty string", () => {
    expect(shape([text("a", "h2", ""), text("p", "normal"), text("b", "h2", "B")]).sections).toEqual([
      ["H2", "", ["a", "p"]],
      ["H2", "B", ["b"]],
    ]);
  });

  it("lists each block on its own without headings, or when grouping leaves one section", () => {
    const flat = {
      grouped: false,
      sections: [
        [null, null, ["a"]],
        [null, null, ["b"]],
      ],
    };
    expect(shape([text("a", "normal"), { key: "b", type: "hero", preview: "", isNew: false }])).toEqual(flat);
    expect(shape([text("a", "h2"), text("b", "normal")])).toEqual(flat);
  });

  it("ticks or unticks a whole section, keeping the field's block order", () => {
    const all = ["a", "p", "b", "c"];
    expect(setPickedKeys(all, ["c", "a"], ["b", "c"], true)).toEqual(["a", "b", "c"]);
    expect(setPickedKeys(all, all, ["a", "p"], false)).toEqual(["b", "c"]);
    expect(setPickedKeys(all, ["p"], ["a", "p"], true)).toEqual(["a", "p"]);
    // After None, picking one block starts again from zero.
    expect(setPickedKeys(all, [], ["b"], true)).toEqual(["b"]);
    expect(setPickedKeys(all, [], ["b"], false)).toEqual([]);
  });

  it("counts whole sections, or blocks once a section is only partly picked", () => {
    const blocks = [text("a", "h2"), text("p", "normal"), text("b", "h2"), text("c", "h2")];
    expect(pickCount(blocks, ["a", "p", "c"])).toEqual({ picked: 2, total: 3, unit: "section" });
    expect(pickCount(blocks, ["p", "c"])).toEqual({ picked: 2, total: 4, unit: "block" });
    expect(pickCount(blocks, [])).toEqual({ picked: 0, total: 3, unit: "section" });
    expect(pickCount([text("a", "normal"), text("b", "normal")], [])).toEqual({ picked: 0, total: 2, unit: "block" });
    expect(pickCount([text("a", "normal"), text("b", "normal")], ["a"])).toEqual({ picked: 1, total: 2, unit: "block" });
  });
});
