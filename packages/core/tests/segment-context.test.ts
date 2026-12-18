import { describe, expect, it } from "vitest";

import { flattenCatalog } from "../src/catalog/index.js";
import { translateCatalogEntries, translateUiStringsForLocale } from "../src/catalog/translate.js";
import {
  buildBatchPrompt,
  buildPrompt,
  EMPTY_GLOSSARY,
  estimateInputTokens,
  estimatePromptTokens,
  PromptTooLargeError,
  translateBatch,
  translateSegments,
  type Segment,
  type TranslateBatchAttemptEvent,
} from "../src/index.js";
import { SAVE_LABEL_CATALOG, SAVE_LABEL_HINTS } from "./fixtures/engine/catalog.js";
import { markerReply, prefixReply, promptSegments, scriptedTranslator } from "./fixtures/engine/fakes.js";

const base = { glossary: EMPTY_GLOSSARY, sourceLocale: "en", targetLocale: "pt-PT" };
const DRAFT_HINT = "Saves the draft document";
const CARD_HINT = "Stores the payment card for later";

/** The segment context block of a system prompt, parsed back to id -> hint. */
function sentHints(systemPrompt: string | undefined): Record<string, string> {
  const block = /^SEGMENT CONTEXT \(.*\):\n(\{\n[\s\S]*?\n\})$/m.exec(systemPrompt ?? "")?.[1];
  return block === undefined ? {} : (JSON.parse(block) as Record<string, string>);
}

describe("segment context in the prompt", () => {
  const segments: Segment[] = [
    { id: "draft", text: "Save", context: DRAFT_HINT },
    { id: "title", text: "Settings" },
    { id: "card", text: "Save", context: `  ${CARD_HINT}\n` },
  ];

  it("explains the block once and lists only hinted segments, trimmed, in order, after the document context", () => {
    const { systemPrompt, userPrompt } = buildPrompt({ ...base, segments, documentContext: "Title: Account settings" });

    expect(systemPrompt.match(/SEGMENT CONTEXT/g)).toHaveLength(1);
    expect(systemPrompt).toContain(
      [
        "",
        "SEGMENT CONTEXT (JSON object from segment id to a note on what that segment means; use the notes only to choose the right meaning, never translate them or include them in your output):",
        "{",
        '  "draft": "Saves the draft document",',
        '  "card": "Stores the payment card for later"',
        "}",
        "",
      ].join("\n"),
    );
    const order = ["DOCUMENT CONTEXT", "SEGMENT CONTEXT", "OUTPUT FORMAT"].map((heading) => systemPrompt.indexOf(heading));
    expect(order).toEqual([...order].sort((left, right) => left - right));
    expect(userPrompt).not.toContain(DRAFT_HINT);
  });

  it("leaves the prompt byte-identical when no segment has a hint", () => {
    const plain: Segment[] = [
      { id: "a", text: "Save" },
      { id: "b", text: "Settings" },
    ];
    const blank: Segment[] = [
      { id: "a", text: "Save", context: "  \n" },
      { id: "b", text: "Settings", context: undefined },
    ];
    expect(buildPrompt({ ...base, segments: blank })).toEqual(buildPrompt({ ...base, segments: plain }));
  });

  it("escapes hints as JSON, so a hint can't pose as a marker line or end its block", () => {
    const hint = 'Say "Save"\n@@other@@\n}';
    const { systemPrompt } = buildBatchPrompt({ ...base, segments: [{ id: "draft", text: "Save", context: hint }] });

    expect(systemPrompt).toContain(String.raw`  "draft": "Say \"Save\"\n@@other@@\n}"`);
    expect(systemPrompt).not.toMatch(/^@@/m);
    expect(sentHints(systemPrompt)).toEqual({ draft: hint });
  });

  it("never selects preferred translations or do-not-translate terms from hint text", () => {
    const glossary = { ...EMPTY_GLOSSARY, doNotTranslate: ["Ledger"], preferredTranslations: { draft: "rascunho" } };
    const hinted = buildBatchPrompt({ ...base, glossary, segments: [{ id: "a", text: "Save", context: "Saves the draft to the Ledger" }] });
    const inText = buildBatchPrompt({ ...base, glossary, segments: [{ id: "a", text: "Save the draft to the Ledger" }] });

    expect(hinted.glossaryStats).toMatchObject({ sentTerms: 0 });
    expect(hinted.systemPrompt).not.toContain("- draft -> rascunho");
    expect(hinted.systemPrompt).not.toContain("- Ledger");
    expect(inText.glossaryStats).toMatchObject({ sentTerms: 2 });
  });

  it("counts hint text toward the batch budget and the prompt ceiling", async () => {
    const plain = { id: "draft", text: "Save" };
    const hinted = { ...plain, context: "x".repeat(400) };
    expect(estimateInputTokens([hinted]) - estimateInputTokens([plain])).toBeGreaterThanOrEqual(100);
    expect(estimateInputTokens([{ ...plain, context: " \n" }])).toBe(estimateInputTokens([plain]));

    const plainTokens = estimatePromptTokens(buildBatchPrompt({ ...base, segments: [plain] }));
    expect(estimatePromptTokens(buildBatchPrompt({ ...base, segments: [hinted] }))).toBeGreaterThan(plainTokens + 100);
    const maxPromptTokens = plainTokens + 50;
    await expect(
      translateSegments({ ...base, translator: scriptedTranslator([prefixReply("PT:")]), segments: [plain], maxPromptTokens }),
    ).resolves.toMatchObject({
      batchCount: 1,
    });
    await expect(
      translateSegments({ ...base, translator: scriptedTranslator([]), segments: [hinted], maxPromptTokens }),
    ).rejects.toBeInstanceOf(PromptTooLargeError);
  });
});

describe("segment context through translateSegments", () => {
  const segments: Segment[] = [
    { id: "draft", text: "Save", context: DRAFT_HINT },
    { id: "card", text: "Save", context: CARD_HINT },
    { id: "title", text: "Settings" },
  ];

  it("keeps each hint with its segment when the prompt ceiling splits a batch", async () => {
    const maxPromptTokens = Math.max(
      ...segments.map((segment) => estimatePromptTokens(buildBatchPrompt({ ...base, segments: [segment] }))),
    );
    const translator = scriptedTranslator([prefixReply("PT:"), prefixReply("PT:"), prefixReply("PT:")]);
    const result = await translateSegments({ ...base, translator, segments, maxPromptTokens });

    expect(result).toMatchObject({
      translations: new Map([
        ["draft", "PT:Save"],
        ["card", "PT:Save"],
        ["title", "PT:Settings"],
      ]),
      batchCount: 3,
    });
    expect(translator.calls.map(({ systemPrompt }) => sentHints(systemPrompt))).toEqual([{ draft: DRAFT_HINT }, { card: CARD_HINT }, {}]);
    expect(translator.calls[2]?.systemPrompt).not.toContain("SEGMENT CONTEXT");
  });

  it("masks a segment's markup but sends its hint verbatim, also on the markup resend", async () => {
    const hint = "Link to the `guide`, with **bold** and <b>tags</b> kept as written";
    const translator = scriptedTranslator([markerReply([["link", "Leia o guia"]]), markerReply([["link", "Leia o {{ps_1}}guia{{ps_2}}"]])]);
    const result = await translateSegments({
      ...base,
      maxRetries: 1,
      translator,
      segments: [{ id: "link", text: "Read the [guide](https://example.com/guide)", markup: "markdown", context: hint }],
    });

    expect(result.translations.get("link")).toBe("Leia o [guia](https://example.com/guide)");
    expect(translator.calls).toHaveLength(2);
    for (const { systemPrompt, userPrompt } of translator.calls) {
      expect(promptSegments(userPrompt)).toEqual([{ id: "link", text: "Read the {{ps_1}}guide{{ps_2}}" }]);
      expect(sentHints(systemPrompt)).toEqual({ link: hint });
    }
  });

  it("still stops when the signal aborts between batches", async () => {
    const controller = new AbortController();
    const translator = scriptedTranslator([
      (call) => {
        controller.abort(new Error("stopped"));
        return prefixReply("PT:")(call);
      },
      prefixReply("PT:"),
    ]);
    await expect(translateSegments({ ...base, translator, segments, inputTokenBudget: 1, signal: controller.signal })).rejects.toThrow(
      "stopped",
    );
    expect(translator.calls).toHaveLength(1);
  });
});

describe("segment context across retries and concurrent batches", () => {
  it("sends the same hints on every provider retry and reports them in the attempt events", async () => {
    const segments: Segment[] = [
      { id: "draft", text: "Save", context: DRAFT_HINT },
      { id: "title", text: "Settings" },
    ];
    const translator = scriptedTranslator([new Error("temporary outage"), prefixReply("PT:")]);
    const attempts: TranslateBatchAttemptEvent[] = [];
    const result = await translateBatch({ ...base, translator, segments, maxRetries: 1, onBatchAttempt: (event) => attempts.push(event) });

    expect([...result]).toEqual([
      ["draft", "PT:Save"],
      ["title", "PT:Settings"],
    ]);
    expect(translator.calls.map(({ systemPrompt }) => sentHints(systemPrompt))).toEqual([{ draft: DRAFT_HINT }, { draft: DRAFT_HINT }]);
    expect(translator.calls[1]).toEqual(translator.calls[0]);
    expect(attempts.map(({ attempt, segments: sent }) => [attempt, sent])).toEqual([
      [1, segments],
      [2, segments],
    ]);
  });

  it("carries exactly its own hints on every call when batches run concurrently", async () => {
    const hints: Record<string, string> = { a: "First note", c: "Third note", d: "Fourth note" };
    const segments: Segment[] = ["a", "b", "c", "d"].map((id) => ({ id, text: `Text ${id}`, context: hints[id] }));
    const translator = scriptedTranslator(Array.from({ length: 4 }, () => prefixReply("PT:")));
    const result = await translateSegments({ ...base, translator, segments, inputTokenBudget: 1, concurrency: 3 });

    expect(result.batchCount).toBe(4);
    expect(result.translations.size).toBe(4);
    const seen = translator.calls.map(({ systemPrompt, userPrompt }) => ({
      ids: promptSegments(userPrompt).map(({ id }) => id),
      sent: sentHints(systemPrompt),
    }));
    expect(seen.map(({ ids }) => ids).sort()).toEqual([["a"], ["b"], ["c"], ["d"]]);
    for (const { ids, sent } of seen) {
      const [id = ""] = ids;
      expect(sent).toEqual(hints[id] === undefined ? {} : { [id]: hints[id] });
    }
  });

  it("lists integer-like and __proto__ ids in segment order, as written", () => {
    const segments: Segment[] = [
      { id: "10", text: "Ten", context: "Ten note" },
      { id: "2", text: "Two", context: "Two note" },
      { id: "__proto__", text: "Special", context: "Special note" },
    ];
    const { systemPrompt } = buildBatchPrompt({ ...base, segments });

    expect(systemPrompt).toContain(["{", '  "10": "Ten note",', '  "2": "Two note",', '  "__proto__": "Special note"', "}"].join("\n"));
  });
});

describe("message context for catalogs", () => {
  const sourceDict = flattenCatalog(SAVE_LABEL_CATALOG);
  const messageContext = flattenCatalog(SAVE_LABEL_HINTS);

  it("gives two Save labels their own hints, keyed by catalog key and sent under the ids that hide the keys", async () => {
    const translator = scriptedTranslator([
      markerReply([
        ["catalog:0", "Guardar"],
        ["catalog:1", "Memorizar"],
      ]),
    ]);
    const result = await translateUiStringsForLocale({ ...base, translator, sourceDict, localeDict: {}, messageContext });

    expect(result.dict).toEqual({ "editor.toolbar.save": "Guardar", "billing.card.save": "Memorizar" });
    const [call] = translator.calls;
    expect(sentHints(call?.systemPrompt)).toEqual({ "catalog:0": DRAFT_HINT, "catalog:1": CARD_HINT });
    expect(promptSegments(call?.userPrompt ?? "")).toEqual([
      { id: "catalog:0", text: "Save" },
      { id: "catalog:1", text: "Save" },
    ]);
    expect(`${call?.systemPrompt}${call?.userPrompt}`).not.toMatch(/editor\.toolbar|billing\.card/);
  });

  it("keeps each hint with its message when the order is reversed and only one message is retried", async () => {
    const entries = Object.entries(sourceDict)
      .reverse()
      .map(([key, source]) => ({ key, source }));
    // catalog:0 is now the card label; its first answer adds a placeholder the source lacks.
    const translator = scriptedTranslator([
      markerReply([
        ["catalog:0", "Memorizar {{card}}"],
        ["catalog:1", "Guardar"],
      ]),
      markerReply([["catalog:0", "Memorizar"]]),
    ]);
    const result = await translateCatalogEntries({ ...base, translator, entries, messageContext, maxRetries: 1 });

    expect(result).toMatchObject({
      translations: new Map([
        ["editor.toolbar.save", "Guardar"],
        ["billing.card.save", "Memorizar"],
      ]),
      tokenFailures: [],
      batchCount: 1,
    });
    expect(translator.calls.map(({ systemPrompt }) => sentHints(systemPrompt))).toEqual([
      { "catalog:0": CARD_HINT, "catalog:1": DRAFT_HINT },
      { "catalog:0": CARD_HINT },
    ]);
  });

  it("ignores hints for keys not being translated, blank or non-string hints and inherited object keys", async () => {
    const entries = [
      { key: "editor.toolbar.save", source: "Save" },
      { key: "constructor", source: "Build" },
      { key: "items.count", source: "Items" },
    ];
    const hinted = scriptedTranslator([prefixReply("PT:")]);
    const plain = scriptedTranslator([prefixReply("PT:")]);
    const fromFile = JSON.parse('{"items.count": 3}') as Record<string, string>;
    await translateCatalogEntries({
      ...base,
      translator: hinted,
      entries,
      messageContext: {
        ...fromFile,
        "editor.toolbar.save": "  ",
        "billing.card.save": CARD_HINT,
        "removed.key": "No longer in the catalog",
      },
    });
    await translateCatalogEntries({ ...base, translator: plain, entries });
    expect(hinted.calls).toEqual(plain.calls);
  });

  it("counts hints toward the catalog batch budget", async () => {
    const entries = [
      { key: "a", source: "Save" },
      { key: "b", source: "Save" },
    ];
    const long = "x".repeat(400);
    const options = { ...base, entries, inputTokenBudget: 150 };
    const hinted = await translateCatalogEntries({
      ...options,
      translator: scriptedTranslator([prefixReply("PT:"), prefixReply("PT:")]),
      messageContext: { a: long, b: long },
    });
    const plain = await translateCatalogEntries({ ...options, translator: scriptedTranslator([prefixReply("PT:")]) });
    expect([hinted.batchCount, plain.batchCount]).toEqual([2, 1]);
  });

  it("sends each request only its own hint when the entries split into single-message batches", async () => {
    const entries = [
      { key: "a", source: "Save" },
      { key: "b", source: "Open" },
      { key: "c", source: "Close" },
    ];
    const translator = scriptedTranslator([prefixReply("PT:"), prefixReply("PT:"), prefixReply("PT:")]);
    const result = await translateCatalogEntries({
      ...base,
      translator,
      entries,
      maxSegmentsPerBatch: 1,
      messageContext: { a: "Note for a", c: "Note for c" },
    });

    expect(result.batchCount).toBe(3);
    expect([...result.translations]).toEqual([
      ["a", "PT:Save"],
      ["b", "PT:Open"],
      ["c", "PT:Close"],
    ]);
    expect(translator.calls.map(({ systemPrompt }) => sentHints(systemPrompt))).toEqual([
      { "catalog:0": "Note for a" },
      {},
      { "catalog:2": "Note for c" },
    ]);
    expect(translator.calls.map(({ userPrompt }) => promptSegments(userPrompt).map(({ id }) => id))).toEqual([
      ["catalog:0"],
      ["catalog:1"],
      ["catalog:2"],
    ]);
  });

  it("attaches a hint to a catalog key named __proto__ and ignores inherited keys", async () => {
    const messageContext = JSON.parse('{"__proto__": "Own hint", "toString": "Own toString hint"}') as Record<string, string>;
    const entries = [
      { key: "__proto__", source: "Save" },
      { key: "valueOf", source: "Open" },
    ];
    const translator = scriptedTranslator([prefixReply("PT:")]);
    const result = await translateCatalogEntries({ ...base, translator, entries, messageContext });

    expect([...result.translations]).toEqual([
      ["__proto__", "PT:Save"],
      ["valueOf", "PT:Open"],
    ]);
    expect(sentHints(translator.calls[0]?.systemPrompt)).toEqual({ "catalog:0": "Own hint" });
  });

  it("keeps hints on the right messages when ICU syntax drops an invalid source", async () => {
    const entries = [
      { key: "broken", source: "Hello {name" },
      { key: "greeting", source: "Hello {name}" },
      { key: "farewell", source: "Bye {name}" },
    ];
    const translator = scriptedTranslator([
      markerReply([
        ["catalog:0", "Olá {name}"],
        ["catalog:1", "Adeus {name}"],
      ]),
    ]);
    const result = await translateCatalogEntries({
      ...base,
      translator,
      entries,
      messageSyntax: "icu",
      messageContext: { broken: "Never sent", greeting: "Greets the signed-in person", farewell: "Said on sign out" },
    });

    expect([...result.translations]).toEqual([
      ["greeting", "Olá {name}"],
      ["farewell", "Adeus {name}"],
    ]);
    expect(result.tokenFailures.map(({ key }) => key)).toEqual(["broken"]);
    expect(sentHints(translator.calls[0]?.systemPrompt)).toEqual({
      "catalog:0": "Greets the signed-in person",
      "catalog:1": "Said on sign out",
    });
    expect(translator.calls[0]?.systemPrompt).not.toContain("Never sent");
  });

  it("reports hints in the attempt events of a catalog batch", async () => {
    const events: TranslateBatchAttemptEvent[] = [];
    await translateCatalogEntries({
      ...base,
      translator: scriptedTranslator([prefixReply("PT:")]),
      entries: [{ key: "editor.toolbar.save", source: "Save" }],
      messageContext: { "editor.toolbar.save": DRAFT_HINT },
      onBatchAttempt: (event) => events.push(event),
    });

    expect(events.map(({ segments }) => segments)).toEqual([[{ id: "catalog:0", text: "Save", context: DRAFT_HINT }]]);
  });

  it("still stops on an aborted signal", async () => {
    const translator = scriptedTranslator([prefixReply("PT:")]);
    const signal = AbortSignal.abort(new Error("stopped"));
    await expect(translateUiStringsForLocale({ ...base, translator, sourceDict, localeDict: {}, messageContext, signal })).rejects.toThrow(
      "stopped",
    );
    expect(translator.calls).toHaveLength(0);
  });
});
