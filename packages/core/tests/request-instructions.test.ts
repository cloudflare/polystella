import { describe, expect, it } from "vitest";

import { jsonAdapter, markdownAdapter, MDX_RULES_VERSION, splitMarkdownText, type NormalizedMdxRules } from "../src/adapters/index.js";
import { translateCatalogEntries, withMessageRules } from "../src/catalog/translate.js";
import { INLINE_MARKUP_PROMPT_RULE } from "../src/inline-markup.js";
import {
  buildBatchPrompt,
  buildPrompt,
  EMPTY_GLOSSARY,
  estimateInputTokens,
  estimatePromptTokens,
  OutputExhaustedError,
  translateSegments,
  type Segment,
} from "../src/index.js";
import { markerReply, prefixReply, promptSegments, scriptedTranslator, type RecordedCall } from "./fixtures/engine/fakes.js";

const base = { glossary: EMPTY_GLOSSARY, sourceLocale: "en", targetLocale: "pt-PT" };
const ONE_SEGMENT_PER_BATCH = { inputTokenBudget: 1 };
const MARKED: Segment = { id: "a", text: "See [the docs](https://example.com/docs).", markup: "markdown" };
const PLAIN: Segment = { id: "b", text: "The bell rings twice an hour.", markup: "markdown" };

interface SentSection {
  headings: string[];
  segments: string[];
}

/** The section headings block of a system prompt, parsed back. */
function sentSections(systemPrompt: string | undefined): SentSection[] {
  const block = /^SECTION HEADINGS \(.*\):\n(\[\n[\s\S]*?\n\])$/m.exec(systemPrompt ?? "")?.[1];
  return block === undefined ? [] : (JSON.parse(block) as SentSection[]);
}

function markdownInput(source: string): { segments: Segment[]; groups: Segment[][] } {
  const parsed = markdownAdapter.parse(source, "docs/guide.md");
  const segments = markdownAdapter.extractSegments(parsed, source, { sourcePath: "docs/guide.md", translatableKeys: {} });
  return { segments, groups: markdownAdapter.groupSegments?.(parsed, segments) ?? [segments] };
}

/** A reply that drops every placeholder, so each masked segment comes back for a resend with corrections. */
function placeholderlessReply(answer: string): (call: RecordedCall) => string {
  return ({ userPrompt }) => markerReply(promptSegments(userPrompt).map(({ id }) => [id, answer]));
}

describe("instructions chosen per request", () => {
  it("gives a plain batch no placeholder guidance but keeps the marker protocol and the caller's instruction", async () => {
    const translator = scriptedTranslator([prefixReply("PT:")]);
    await translateSegments({ ...base, translator, segments: [PLAIN], promptInstruction: "Keep the tone formal." });

    const [call] = translator.calls;
    expect(call?.systemPrompt).not.toContain(INLINE_MARKUP_PROMPT_RULE);
    expect(call?.systemPrompt).not.toContain("{{ps_");
    expect(call?.systemPrompt).toContain("Keep the tone formal.");
    expect(call?.systemPrompt).toContain("OUTPUT FORMAT:");
  });

  it("gives an unmarked batch inside a marked document the marker protocol without the placeholder rule", async () => {
    const translator = scriptedTranslator([prefixReply("PT:"), prefixReply("PT:")]);
    const result = await translateSegments({ ...base, translator, segments: [MARKED, PLAIN], ...ONE_SEGMENT_PER_BATCH });

    expect(result.translations.get("a")).toBe("PT:See [the docs](https://example.com/docs).");
    const [marked, plain] = translator.calls;
    expect(marked?.userPrompt).toContain("{{ps_1}}the docs{{ps_2}}");
    expect(marked?.systemPrompt).toContain(INLINE_MARKUP_PROMPT_RULE);
    expect(plain?.systemPrompt).not.toContain(INLINE_MARKUP_PROMPT_RULE);
    for (const call of translator.calls) {
      expect(call.systemPrompt).toContain("OUTPUT FORMAT:");
      expect(call.userPrompt).toContain("Each segment is preceded by a marker line @@<segment-id>@@");
    }
  });

  it("sends correction notes only on the resend, each request with only its own segments' corrections", async () => {
    const marked = [MARKED, { ...MARKED, id: "c", text: "Read [the guide](https://example.com/guide)." }];
    const translator = scriptedTranslator([
      placeholderlessReply("Veja os documentos."),
      placeholderlessReply("Leia o guia."),
      prefixReply("PT:"),
      prefixReply("PT:"),
    ]);
    const result = await translateSegments({ ...base, maxRetries: 1, translator, segments: marked, ...ONE_SEGMENT_PER_BATCH });

    expect(result.batchCount).toBe(4);
    const [firstA, firstC, resendA, resendC] = translator.calls;
    expect(firstA?.systemPrompt).not.toContain("CORRECTIONS");
    expect(firstC?.systemPrompt).not.toContain("CORRECTIONS");
    expect(promptSegments(resendA?.userPrompt ?? "").map(({ id }) => id)).toEqual(["a"]);
    expect(resendA?.systemPrompt).toContain("- Segment a\n  Previous answer: Veja os documentos.");
    expect(resendA?.systemPrompt).not.toContain("- Segment c");
    expect(resendC?.systemPrompt).toContain("- Segment c\n  Previous answer: Leia o guia.");
    expect(resendC?.systemPrompt).not.toContain("- Segment a");
    expect(resendC?.systemPrompt).toContain(INLINE_MARKUP_PROMPT_RULE);
  });

  it("sizes each request from its own final prompt, so a split resend carries only its own correction", async () => {
    const marked = [MARKED, { ...MARKED, id: "c", text: "Read [the guide](https://example.com/guide)." }];
    const longAnswer = "x".repeat(4000);
    const maxPromptTokens = 1800;
    const translator = scriptedTranslator([placeholderlessReply(longAnswer), prefixReply("PT:"), prefixReply("PT:")]);
    // The first call and both halves of the resend draw on the batch's one budget.
    const result = await translateSegments({ ...base, maxRetries: 2, translator, segments: marked, maxPromptTokens });

    // Each correction quotes 4000 characters (about 1000 tokens): both in one prompt, or in each half, exceed the ceiling.
    expect(result.batchCount).toBe(3);
    expect(result.translations.get("c")).toBe("PT:Read [the guide](https://example.com/guide).");
    const [, resendA, resendC] = translator.calls;
    expect(promptSegments(resendA?.userPrompt ?? "").map(({ id }) => id)).toEqual(["a"]);
    expect(resendA?.systemPrompt).toContain("- Segment a");
    expect(resendA?.systemPrompt).not.toContain("- Segment c");
    expect(resendC?.systemPrompt).toContain("- Segment c");
    expect(resendC?.systemPrompt).not.toContain("- Segment a");
    for (const call of translator.calls) expect(estimatePromptTokens(call)).toBeLessThanOrEqual(maxPromptTokens);
  });

  it("splits a batch whose section headings push it over the prompt ceiling", async () => {
    // About 300 tokens of headings per section: one fits under the ceiling, both together don't.
    const segments: Segment[] = [
      { id: "a", text: "First.", headingPath: ["A".repeat(1200)] },
      { id: "b", text: "Second.", headingPath: ["B".repeat(1200)] },
    ];
    const withoutHeadings = estimatePromptTokens(buildBatchPrompt({ ...base, segments: segments.map(({ id, text }) => ({ id, text })) }));
    const maxPromptTokens = withoutHeadings + 450;
    const translator = scriptedTranslator([prefixReply("PT:"), prefixReply("PT:")]);
    const result = await translateSegments({ ...base, translator, segments, maxPromptTokens });

    expect(result.batchCount).toBe(2);
    for (const call of translator.calls) expect(estimatePromptTokens(call)).toBeLessThanOrEqual(maxPromptTokens);
  });
});

describe("message rules chosen per catalog attempt", () => {
  const plural = { key: "files", source: "{{n, plural, one {# file} other {# files}}}" };
  const greeting = { key: "hi", source: "Hi {{name}}" };

  it("sends a plain batch no placeholder, apostrophe or ICU rule and no correction notes", async () => {
    const translator = scriptedTranslator([markerReply([["catalog:0", "Guardar"]])]);
    await translateCatalogEntries({ ...base, translator, entries: [{ key: "save", source: "Save" }] });

    const prompt = translator.calls[0]?.systemPrompt ?? "";
    for (const absent of ["[placeholders]", "[apostrophes]", "[icu-messages]", "STYLE RULES", "CORRECTIONS"])
      expect(prompt).not.toContain(absent);
  });

  it("keeps ICU guidance for branching messages and drops it on a retry of plain messages, with corrections only there", async () => {
    const translator = scriptedTranslator([
      markerReply([
        ["catalog:0", "{{n, plural, one {# Datei} other {# Dateien}}}"],
        ["catalog:1", "Hallo"],
      ]),
      markerReply([["catalog:1", "Hallo {{name}}"]]),
    ]);
    const result = await translateCatalogEntries({ ...base, targetLocale: "de", translator, entries: [plural, greeting], maxRetries: 1 });

    expect(result.tokenFailures).toEqual([]);
    const [first, retry] = translator.calls;
    expect(first?.systemPrompt).toContain("[icu-messages]");
    expect(first?.systemPrompt).toContain("[placeholders]");
    expect(first?.systemPrompt).not.toContain("CORRECTIONS");
    expect(promptSegments(retry?.userPrompt ?? "").map(({ id }) => id)).toEqual(["catalog:1"]);
    expect(retry?.systemPrompt).not.toContain("[icu-messages]");
    expect(retry?.systemPrompt).toContain("[placeholders]");
    expect(retry?.systemPrompt).toContain("CORRECTIONS");
  });

  it("drops the hint block and its explanation when the retry no longer carries the only hinted message", async () => {
    const translator = scriptedTranslator([
      markerReply([
        ["catalog:0", "Guardar"],
        ["catalog:1", "Olá"],
      ]),
      markerReply([["catalog:1", "Olá {{name}}"]]),
    ]);
    await translateCatalogEntries({
      ...base,
      translator,
      entries: [{ key: "save", source: "Save" }, greeting],
      messageContext: { save: "Button that saves a draft." },
      maxRetries: 1,
    });

    expect(translator.calls[0]?.systemPrompt).toContain("SEGMENT CONTEXT");
    expect(translator.calls[1]?.systemPrompt).not.toContain("SEGMENT CONTEXT");
    expect(translator.calls[1]?.systemPrompt).not.toContain("a note on what that segment means");
  });
});

describe("instructions for smaller requests after output exhaustion", () => {
  const exhausted = () => new OutputExhaustedError({ modelId: "test/scripted", maxTokens: 64 });

  it("gives each half of a split batch only the placeholder rule its own segments need", async () => {
    const translator = scriptedTranslator([exhausted(), prefixReply("PT:"), prefixReply("PT:")]);
    const result = await translateSegments({ ...base, translator, segments: [MARKED, PLAIN], maxRetries: 2 });

    expect([...result.translations.keys()]).toEqual(["a", "b"]);
    const [whole, marked, plain] = translator.calls;
    expect(promptSegments(marked?.userPrompt ?? "").map(({ id }) => id)).toEqual(["a"]);
    expect(whole?.systemPrompt).toContain(INLINE_MARKUP_PROMPT_RULE);
    expect(marked?.systemPrompt).toContain(INLINE_MARKUP_PROMPT_RULE);
    expect(plain?.systemPrompt).not.toContain(INLINE_MARKUP_PROMPT_RULE);
  });

  it("gives each half of a split catalog batch only the message rules its own messages need", async () => {
    const translator = scriptedTranslator([
      exhausted(),
      markerReply([["catalog:0", "{{n, plural, one {# Datei} other {# Dateien}}}"]]),
      markerReply([["catalog:1", "Speichern"]]),
    ]);
    const entries = [
      { key: "files", source: "{{n, plural, one {# file} other {# files}}}" },
      { key: "save", source: "Save" },
    ];
    const result = await translateCatalogEntries({ ...base, targetLocale: "de", translator, entries, maxRetries: 2 });

    expect(result.translations.get("save")).toBe("Speichern");
    const [whole, branching, plain] = translator.calls;
    expect(whole?.systemPrompt).toContain("[icu-messages]");
    expect(branching?.systemPrompt).toContain("[icu-messages]");
    for (const absent of ["[icu-messages]", "[placeholders]", "[apostrophes]"]) expect(plain?.systemPrompt).not.toContain(absent);
  });
});

describe("section headings", () => {
  it("sends no context block or heading explanation for JSON, whose ids already show each field path", async () => {
    const source = JSON.stringify({ nav: { home: "Home", about: "About us" } });
    const options = { sourcePath: "data/site.json", translatableKeys: { "data/**": ["nav.home", "nav.about"] } };
    const segments = jsonAdapter.extractSegments(jsonAdapter.parse(source), source, options);
    const translator = scriptedTranslator([prefixReply("PT:")]);
    await translateSegments({ ...base, translator, segments });

    const [call] = translator.calls;
    expect(promptSegments(call?.userPrompt ?? "").map(({ id }) => id)).toEqual(["nav.home", "nav.about"]);
    expect(call?.systemPrompt).not.toMatch(/SECTION HEADINGS|SEGMENT CONTEXT|DOCUMENT CONTEXT|headings/);
  });

  it("builds no context block when nothing in the request has context", () => {
    const { systemPrompt, userPrompt } = buildPrompt({ ...base, segments: [{ id: "a", text: "Hello" }] });
    expect(`${systemPrompt}\n${userPrompt}`).not.toMatch(/CONTEXT|SECTION HEADINGS/);
  });

  it("keeps a heading containing '>' as one element and sends only its visible text, never a link URL", () => {
    const { segments } = markdownInput("# Install\n\n## Linux > [Debian](https://example.com/debian) `apt`\n\nRun it.\n");
    expect(segments.map(({ id, headingPath }) => [id, headingPath])).toEqual([
      ["body:0", ["Install"]],
      ["body:1", ["Install", "Linux > Debian apt"]],
      ["body:2", ["Install", "Linux > Debian apt"]],
    ]);

    const { systemPrompt, userPrompt } = buildBatchPrompt({ ...base, segments });
    expect(sentSections(systemPrompt)).toEqual([
      { headings: ["Install"], segments: ["body:0"] },
      { headings: ["Install", "Linux > Debian apt"], segments: ["body:1", "body:2"] },
    ]);
    expect(systemPrompt).not.toContain("https://example.com/debian");
    expect(userPrompt).not.toContain("SECTION HEADINGS");
  });

  it("keeps a hard line break as a space and an image's alt text in a heading", () => {
    const { segments } = markdownInput("Plans\\\nand prices\n===\n\n## ![Pro plan](pro.png)\n\nText.\n");
    expect(segments.at(-1)?.headingPath).toEqual(["Plans and prices", "Pro plan"]);
  });

  it("keeps each group's own path when two groups share a batch, and leaves text before the first heading out", async () => {
    const { segments, groups } = markdownInput("Intro.\n\n# Returns\n\nSend it back.\n\n# Shipping\n\nWe ship weekly.\n");
    expect(groups).toHaveLength(3);
    const translator = scriptedTranslator([prefixReply("PT:")]);
    await translateSegments({ ...base, translator, segments, groups });

    expect(translator.calls).toHaveLength(1);
    expect(sentSections(translator.calls[0]?.systemPrompt)).toEqual([
      { headings: ["Returns"], segments: ["body:1", "body:2"] },
      { headings: ["Shipping"], segments: ["body:3", "body:4"] },
    ]);
  });

  it("keeps a split group's path on both halves, also across a masked segment", async () => {
    const { segments, groups } = markdownInput(
      "# Returns\n\nSend it back with [the form](https://example.com/form).\n\nRefunds take a week.\n",
    );
    expect(groups).toHaveLength(1);
    const translator = scriptedTranslator([prefixReply("PT:"), prefixReply("PT:"), prefixReply("PT:")]);
    await translateSegments({ ...base, translator, segments, groups, ...ONE_SEGMENT_PER_BATCH });

    expect(translator.calls.map((call) => sentSections(call.systemPrompt))).toEqual([
      [{ headings: ["Returns"], segments: ["body:0"] }],
      [{ headings: ["Returns"], segments: ["body:1"] }],
      [{ headings: ["Returns"], segments: ["body:2"] }],
    ]);
    expect(translator.calls[1]?.userPrompt).toContain("{{ps_1}}the form{{ps_2}}");
  });

  it("tells the model an explicit note beats the section headings only when a request has both", () => {
    const rule = "Where a note and the section headings suggest different meanings, follow the note.";
    const note = { id: "a", text: "Save", context: "Saves the draft, not a payment card." };
    const both = buildPrompt({ ...base, segments: [{ ...note, headingPath: ["Payment cards"] }] }).systemPrompt;
    const noteOnly = buildPrompt({ ...base, segments: [note] }).systemPrompt;
    const headingsOnly = buildPrompt({ ...base, segments: [{ id: "a", text: "Save", headingPath: ["Payment cards"] }] }).systemPrompt;

    expect(both).toContain(rule);
    expect(both.indexOf("SECTION HEADINGS")).toBeLessThan(both.indexOf("SEGMENT CONTEXT"));
    expect(both.indexOf("SEGMENT CONTEXT")).toBeLessThan(both.indexOf(rule));
    expect(noteOnly).not.toContain(rule);
    expect(headingsOnly).not.toContain(rule);
    expect(headingsOnly).not.toContain("SEGMENT CONTEXT");
  });

  it("never selects a preferred translation from heading text alone", () => {
    const glossary = { ...EMPTY_GLOSSARY, preferredTranslations: { Pricing: "Preços" } };
    const segments: Segment[] = [{ id: "a", text: "Plans start at five dollars.", headingPath: ["Pricing"] }];
    const { systemPrompt, glossaryStats } = buildBatchPrompt({ ...base, glossary, segments });

    expect(systemPrompt).toContain('{"headings":["Pricing"],"segments":["a"]}');
    expect(systemPrompt).not.toContain("Preços");
    expect(glossaryStats).toMatchObject({ sentTerms: 0 });
  });

  it("counts each section's headings once toward the batch estimate", () => {
    const plain: Segment[] = [
      { id: "a", text: "One." },
      { id: "b", text: "Two." },
    ];
    const headingPath = ["H".repeat(800)];
    const oneSection = estimateInputTokens(plain.map((segment) => ({ ...segment, headingPath })));
    const twoSections = estimateInputTokens(plain.map((segment, index) => ({ ...segment, headingPath: [`${index}`.repeat(800)] })));

    expect(oneSection).toBeGreaterThan(estimateInputTokens(plain) + 150);
    expect(twoSections).toBeGreaterThan(oneSection + 150);
  });

  it("still stops on an aborted signal", async () => {
    const { segments, groups } = markdownInput("# Returns\n\nSend it back.\n");
    const translator = scriptedTranslator([prefixReply("PT:")]);
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));

    await expect(translateSegments({ ...base, translator, segments, groups, signal: controller.signal })).rejects.toThrow("cancelled");
    await expect(
      translateCatalogEntries({ ...base, translator, entries: [{ key: "save", source: "Save" }], signal: controller.signal }),
    ).rejects.toThrow("cancelled");
    expect(translator.calls).toHaveLength(0);
  });
});

describe("heading paths from the Markdown adapter", () => {
  const paths = (source: string, sourcePath = "docs/guide.md", translatableKeys: Record<string, string[]> = {}) => {
    const parsed = markdownAdapter.parse(source, sourcePath);
    return markdownAdapter
      .extractSegments(parsed, source, { sourcePath, translatableKeys })
      .map(({ id, text, headingPath }) => [id, text, headingPath] as const);
  };

  it("pops to the right level across skipped levels and shallower headings", () => {
    const result = paths("# A\n\n### C\n\nc text\n\n## B\n\nb text\n\n#### D\n\nd text\n\n# E\n\ne text\n");
    expect(result.filter(([, text]) => text.endsWith("text")).map(([, text, path]) => [text, path])).toEqual([
      ["c text", ["A", "C"]],
      ["b text", ["A", "B"]],
      ["d text", ["A", "B", "D"]],
      ["e text", ["E"]],
    ]);
  });

  it("gives setext headings a path, leaves text before the first heading and frontmatter without one", () => {
    const result = paths("---\ntitle: Hi\n---\n\nIntro.\n\nTitle\n=====\n\nSub\n---\n\nBody.\n", "docs/guide.md", { "docs/**": ["title"] });
    expect(result.map(([id, text, path]) => [id, text, path])).toEqual([
      ["body:0", "Intro.", undefined],
      ["body:1", "Title", ["Title"]],
      ["body:2", "Sub", ["Title", "Sub"]],
      ["body:3", "Body.", ["Title", "Sub"]],
      ["fm:title", "Hi", undefined],
    ]);
  });

  it("keeps an empty heading out of the path but still ends the sections it closes", () => {
    const result = paths("# T\n\n## A\n\na text\n\n##\n\nafter empty\n");
    expect(result.map(([, text, path]) => [text, path])).toEqual([
      ["T", ["T"]],
      ["A", ["T", "A"]],
      ["a text", ["T", "A"]],
      ["after empty", ["T"]],
    ]);
  });

  it("scopes a heading inside a blockquote or list item to that container", () => {
    const result = paths("# Top\n\n> ## Quoted\n> in quote\n\n- ## Listed\n  in item\n- next item\n\nafter\n");
    expect(result.map(([, text, path]) => [text, path])).toEqual([
      ["Top", ["Top"]],
      ["Quoted", ["Top", "Quoted"]],
      ["in quote", ["Top", "Quoted"]],
      ["Listed", ["Top", "Listed"]],
      ["in item", ["Top", "Listed"]],
      ["next item", ["Top"]],
      ["after", ["Top"]],
    ]);
  });

  it("keeps an MDX expression out of the path and gives inline-JSX attribute segments the section", () => {
    const source = '# Hello {props.name}\n\nClick <Icon label="Download" />.\n';
    const rules: NormalizedMdxRules = {
      htmlAttributes: {},
      components: { Icon: { children: false, props: ["label"] } },
      data: {},
      version: MDX_RULES_VERSION,
    };
    const parsed = markdownAdapter.parse(source, "docs/guide.mdx");
    const segments = markdownAdapter.extractSegments(parsed, source, {
      sourcePath: "docs/guide.mdx",
      translatableKeys: {},
      mdxRules: rules,
    });

    expect(segments[0]?.headingPath).toEqual(["Hello"]);
    expect(segments[1]?.headingPath).toEqual(["Hello"]);
    const label = segments.find(({ id }) => id.startsWith("mdx:inline-attr:Icon.label"));
    expect(label).toMatchObject({ text: "Download", headingPath: ["Hello"] });
  });

  it("matches splitMarkdownText and keeps the same segment objects through groupSegments", () => {
    const source = "Intro.\n\n# A\n\nText.\n\n## B\n\nMore.\n";
    const parsed = markdownAdapter.parse(source, "docs/guide.md");
    const segments = markdownAdapter.extractSegments(parsed, source, { sourcePath: "docs/guide.md", translatableKeys: {} });

    expect(splitMarkdownText(source).segments).toEqual(segments);
    const groups = markdownAdapter.groupSegments?.(parsed, segments) ?? [];
    const flat = groups.flat();
    expect(flat).toHaveLength(segments.length);
    flat.forEach((segment, index) => expect(segment).toBe(segments[index]));
    expect(flat.map(({ headingPath }) => headingPath)).toEqual([undefined, ["A"], ["A"], ["A", "B"], ["A", "B"]]);
  });
});

describe("heading paths through translateSegments", () => {
  const marked = (id: string, headingPath: string[]): Segment => ({ ...MARKED, id, headingPath });

  it("reports headingPath in attempt events and counts it in the estimate", async () => {
    const segments: Segment[] = [{ ...PLAIN, headingPath: ["Returns"] }];
    const events: Array<{ segments: Segment[]; estimatedInputTokens: number }> = [];
    await translateSegments({
      ...base,
      translator: scriptedTranslator([prefixReply("PT:")]),
      segments,
      onBatchAttempt: (event) => events.push(event),
    });

    expect(events).toHaveLength(1);
    expect(events[0]?.segments[0]?.headingPath).toEqual(["Returns"]);
    expect(events[0]?.estimatedInputTokens).toBe(estimateInputTokens(segments));
    expect(events[0]?.estimatedInputTokens).toBeGreaterThan(estimateInputTokens([PLAIN]));
  });

  it("keeps a masked segment's headingPath on the first request and on its resend", async () => {
    const translator = scriptedTranslator([placeholderlessReply("Veja."), prefixReply("PT:")]);
    await translateSegments({ ...base, maxRetries: 1, translator, segments: [marked("a", ["Docs", "Links"])] });

    expect(translator.calls).toHaveLength(2);
    for (const call of translator.calls)
      expect(sentSections(call.systemPrompt)).toEqual([{ headings: ["Docs", "Links"], segments: ["a"] }]);
    expect(translator.calls[1]?.systemPrompt).toContain("CORRECTIONS");
  });

  it("gives concurrent requests only their own placeholder rule and sections", async () => {
    const segments = [marked("a", ["One"]), { ...PLAIN, headingPath: ["Two"] }, marked("c", ["Three"])];
    const translator = scriptedTranslator([prefixReply("PT:"), prefixReply("PT:"), prefixReply("PT:")]);
    await translateSegments({ ...base, translator, segments, concurrency: 3, ...ONE_SEGMENT_PER_BATCH });

    expect(translator.calls).toHaveLength(3);
    for (const call of translator.calls) {
      const id = promptSegments(call.userPrompt)[0]!.id;
      const expected = { a: "One", b: "Two", c: "Three" }[id as "a" | "b" | "c"];
      expect(sentSections(call.systemPrompt)).toEqual([{ headings: [expected], segments: [id] }]);
      expect(call.systemPrompt.includes(INLINE_MARKUP_PROMPT_RULE)).toBe(id !== "b");
    }
  });
});

describe("message rules for icu catalogs", () => {
  it("adds the placeholder rule only when a message has a brace", async () => {
    const plain = scriptedTranslator([markerReply([["catalog:0", "Guardar"]])]);
    await translateCatalogEntries({ ...base, translator: plain, messageSyntax: "icu", entries: [{ key: "save", source: "Save" }] });
    expect(plain.calls[0]?.systemPrompt).not.toContain("[placeholders]");
    expect(plain.calls[0]?.systemPrompt).not.toContain("[apostrophes]");

    const named = scriptedTranslator([markerReply([["catalog:0", "Olá {name}"]])]);
    await translateCatalogEntries({ ...base, translator: named, messageSyntax: "icu", entries: [{ key: "hi", source: "Hi {name}" }] });
    expect(named.calls[0]?.systemPrompt).toContain("[placeholders]");
    expect(named.calls[0]?.systemPrompt).toContain("[apostrophes]");
  });
});

describe("message rules for text placeholders", () => {
  it("keeps the placeholder rule, without the apostrophe rule, for %{name} and numbered tags", () => {
    for (const source of ["Hi %{name}", "Read <0>the guide</0>", "Line<1/>break"]) {
      const rules = withMessageRules(EMPTY_GLOSSARY, [source], "pt-PT").styleRules.map(({ category }) => category);
      expect(rules, source).toEqual(["placeholders"]);
    }
    expect(withMessageRules(EMPTY_GLOSSARY, ["Save 100% now, a < b"], "pt-PT").styleRules).toEqual([]);
  });
});
