import { describe, expect, it, vi } from "vitest";

import { translateCatalogEntries, translateUiStringsForLocale, type CatalogTranslationEntry } from "../src/catalog/translate.js";
import {
  EMPTY_GLOSSARY,
  translateSegments,
  type Segment,
  type TranslationFinding,
  type TranslationValidator,
  type TranslationValidatorInput,
} from "../src/index.js";
import { runTranslationValidator } from "../src/validator.js";
import { markerReply, promptSegments, scriptedTranslator } from "./fixtures/engine/fakes.js";
import { keptWarnings, outcomeFindings } from "./fixtures/outcomes.js";

const base = { glossary: EMPTY_GLOSSARY, sourceLocale: "en", targetLocale: "pt-PT" };

const segments: Segment[] = [
  { id: "title", text: "Spring catalogue" },
  { id: "button", text: "Buy now" },
];

/** A validator that answers each call with the next findings and records what it was given. */
function scriptedValidator(...answers: TranslationFinding[][]): TranslationValidator & { inputs: TranslationValidatorInput[] } {
  const inputs: TranslationValidatorInput[] = [];
  const validator = async (input: TranslationValidatorInput) => {
    inputs.push(input);
    return answers[inputs.length - 1] ?? [];
  };
  return Object.assign(validator, { inputs });
}

const checkedIds = (input: TranslationValidatorInput | undefined) =>
  input?.translations.map(({ segment, translation }) => [segment.id, segment.text, translation]);

describe("translateSegments with a validator", () => {
  const reply = markerReply([
    ["title", "Catálogo de primavera"],
    ["button", "Compre já agora mesmo"],
  ]);

  it("reports an advisory finding and keeps the translation", async () => {
    const finding: TranslationFinding = { id: "button", severity: "advisory", message: "longer than 12 characters", rule: "max-length" };
    const validator = scriptedValidator([finding]);
    const controller = new AbortController();
    const result = await translateSegments({
      ...base,
      maxRetries: 1,
      translator: scriptedTranslator([reply]),
      segments,
      validator,
      signal: controller.signal,
    });

    expect(result).toMatchObject({
      translations: new Map([
        ["title", "Catálogo de primavera"],
        ["button", "Compre já agora mesmo"],
      ]),
      batchCount: 1,
    });
    expect(outcomeFindings(result)).toEqual([finding]);
    expect(validator.inputs).toHaveLength(1);
    expect(checkedIds(validator.inputs[0])).toEqual([
      ["title", "Spring catalogue", "Catálogo de primavera"],
      ["button", "Buy now", "Compre já agora mesmo"],
    ]);
    expect(validator.inputs[0]).toMatchObject({ sourceLocale: "en", targetLocale: "pt-PT", signal: controller.signal });
  });

  it("resends only a blocked segment with the finding as the correction, then fails naming it", async () => {
    const blocked: TranslationFinding = { id: "button", severity: "blocking", message: "longer than 12 characters" };
    const fixed = markerReply([["button", "Comprar"]]);
    const translator = scriptedTranslator([reply, fixed]);
    const validator = scriptedValidator([blocked], []);
    const result = await translateSegments({ ...base, maxRetries: 1, translator, segments, validator });

    expect(result.translations.get("button")).toBe("Comprar");
    expect(outcomeFindings(result)).toEqual([]);
    expect(promptSegments(translator.calls[1]?.userPrompt ?? "").map(({ id }) => id)).toEqual(["button"]);
    expect(translator.calls[1]?.systemPrompt).toContain(
      "- Segment button\n  Previous answer: Compre já agora mesmo\n  Problem: longer than 12 characters",
    );
    expect(checkedIds(validator.inputs[1])).toEqual([["button", "Buy now", "Comprar"]]);

    const stubborn = scriptedTranslator([reply, markerReply([["button", "Compre já agora"]])]);
    await expect(
      translateSegments({ ...base, maxRetries: 1, translator: stubborn, segments, validator: scriptedValidator([blocked], [blocked]) }),
    ).rejects.toThrow('[polystella] translation validator blocked 1 segment(s) after a resend, first "button": longer than 12 characters');
  });

  it("quotes the masked answer, not the restored markup, when it resends a blocked segment", async () => {
    const linked: Segment[] = [{ id: "a", text: 'Read the <a href="https://docs.example/guide">guide</a>', markup: "html" }];
    const translator = scriptedTranslator([
      markerReply([["a", "Leia o {{ps_1}}manual{{ps_2}}"]]),
      markerReply([["a", "Leia o {{ps_1}}guia{{ps_2}}"]]),
    ]);
    const validator = scriptedValidator([{ id: "a", severity: "blocking", message: 'say "guia"' }], []);
    const result = await translateSegments({ ...base, maxRetries: 1, translator, segments: linked, validator });

    expect(result.translations.get("a")).toBe('Leia o <a href="https://docs.example/guide">guia</a>');
    expect(checkedIds(validator.inputs[0])?.[0]?.[2]).toBe('Leia o <a href="https://docs.example/guide">manual</a>');
    expect(translator.calls[1]?.systemPrompt).toContain("Previous answer: Leia o {{ps_1}}manual{{ps_2}}");
    expect(translator.calls.map((call) => call.systemPrompt + call.userPrompt).join("")).not.toContain("docs.example");
  });

  it("checks only translations that passed the markup check", async () => {
    const mixed: Segment[] = [{ id: "a", text: "Read the <b>guide</b>", markup: "html" }, ...segments];
    const translator = scriptedTranslator([
      markerReply([
        ["a", "Leia o guia"],
        ["title", "Catálogo"],
        ["button", "Comprar"],
      ]),
      markerReply([["a", "Leia o {{ps_1}}guia{{ps_2}}"]]),
    ]);
    const validator = scriptedValidator();
    await translateSegments({ ...base, maxRetries: 1, translator, segments: mixed, validator });
    expect(validator.inputs.map((input) => input.translations.map(({ segment }) => segment.id))).toEqual([["title", "button"], ["a"]]);
  });

  it("checks a translation that missed a glossary entry only after its resend", async () => {
    const glossary = { ...EMPTY_GLOSSARY, preferredTranslations: { catalogue: "catálogo" } };
    const translator = scriptedTranslator([
      markerReply([
        ["title", "Lista de primavera"],
        ["button", "Comprar"],
      ]),
      markerReply([["title", "O catálogo de primavera"]]),
    ]);
    const validator = scriptedValidator();
    await translateSegments({ ...base, maxRetries: 1, glossary, translator, segments, validator });
    expect(validator.inputs.map((input) => input.translations.map(({ segment }) => segment.id))).toEqual([["button"], ["title"]]);
  });

  it("is not called when the reply's markers are wrong", async () => {
    const validator = vi.fn<TranslationValidator>(() => []);
    await expect(
      translateSegments({ ...base, maxRetries: 1, translator: scriptedTranslator(["no markers"]), segments, validator }),
    ).rejects.toThrow();
    expect(validator).not.toHaveBeenCalled();
  });

  it("changes nothing without a validator, or with one that finds nothing", async () => {
    const plain = scriptedTranslator([reply]);
    const checked = scriptedTranslator([reply]);
    const without = await translateSegments({ ...base, maxRetries: 1, translator: plain, segments });
    const withEmpty = await translateSegments({ ...base, maxRetries: 1, translator: checked, segments, validator: () => [] });

    expect(without).toMatchObject({ translations: withEmpty.translations, batchCount: 1 });
    expect(outcomeFindings(without)).toEqual([]);
    expect(outcomeFindings(withEmpty)).toEqual([]);
    expect(checked.calls).toEqual(plain.calls);
  });

  it("fails the call when the validator throws, without resending", async () => {
    const translator = scriptedTranslator([reply, reply]);
    const broken = new Error("wordlist unavailable");
    await expect(
      translateSegments({
        ...base,
        translator,
        segments,
        maxRetries: 2,
        validator: () => {
          throw broken;
        },
      }),
    ).rejects.toBe(broken);
    expect(translator.calls).toHaveLength(1);
  });

  it("rejects a finding for a segment it was not given", async () => {
    await expect(
      translateSegments({
        ...base,
        translator: scriptedTranslator([reply]),
        segments,
        validator: () => [{ id: "footer", severity: "advisory", message: "x" }],
      }),
    ).rejects.toThrow('[polystella] translation validator returned a finding for "footer", which it was not given');
    const unknownSeverity = { id: "button", severity: "error", message: "x" } as unknown as TranslationFinding;
    await expect(
      translateSegments({ ...base, maxRetries: 1, translator: scriptedTranslator([reply]), segments, validator: () => [unknownSeverity] }),
    ).rejects.toThrow('[polystella] translation validator returned severity "error" for "button"; use "advisory" or "blocking"');
  });

  it("fails the call when a segment resent for its markup is blocked after the resend", async () => {
    const linked: Segment[] = [{ id: "a", text: "Read the <b>guide</b>", markup: "html" }];
    const translator = scriptedTranslator([markerReply([["a", "Leia o guia"]]), markerReply([["a", "Leia o {{ps_1}}manual{{ps_2}}"]])]);
    const validator = scriptedValidator([{ id: "a", severity: "blocking", message: 'say "guia"' }]);
    await expect(translateSegments({ ...base, maxRetries: 1, translator, segments: linked, validator })).rejects.toThrow(
      '[polystella] translation validator blocked 1 segment(s) after a resend, first "a": say "guia"',
    );
    expect(translator.calls).toHaveLength(2);
  });

  it("passes the signal, and cancelling stops the call while the validator runs", async () => {
    const controller = new AbortController();
    let seen: AbortSignal | undefined;
    const validator: TranslationValidator = ({ signal }) => {
      seen = signal;
      queueMicrotask(() => controller.abort(new Error("stopped")));
      return new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
    };
    await expect(
      translateSegments({
        ...base,
        maxRetries: 1,
        translator: scriptedTranslator([reply]),
        segments,
        validator,
        signal: controller.signal,
      }),
    ).rejects.toThrow("stopped");
    expect(seen?.aborted).toBe(true);

    const late = new AbortController();
    const ignoresSignal: TranslationValidator = () => {
      late.abort(new Error("stopped late"));
      return [];
    };
    await expect(
      translateSegments({
        ...base,
        maxRetries: 1,
        translator: scriptedTranslator([reply]),
        segments,
        validator: ignoresSignal,
        signal: late.signal,
      }),
    ).rejects.toThrow("stopped late");
  });

  it("does not start the validator once the signal is aborted", async () => {
    const validator = vi.fn<TranslationValidator>(() => []);
    const input = { translations: [], sourceLocale: "en", targetLocale: "pt-PT", signal: AbortSignal.abort(new Error("cancelled")) };
    await expect(runTranslationValidator(validator, input)).rejects.toThrow("cancelled");
    expect(validator).not.toHaveBeenCalled();
  });
});

describe("catalog translation with a validator", () => {
  const entries = [
    { key: "shop.title", source: "Spring catalogue" },
    { key: "shop.buy", source: "Buy now" },
    { key: "shop.greeting", source: "Hello {{name}}" },
  ];
  const reply = markerReply([
    ["catalog:0", "Catálogo de primavera"],
    ["catalog:1", "Compre já agora mesmo"],
    ["catalog:2", "Olá {{name}}"],
  ]);

  it("reports advisory findings by catalog key and keeps the messages", async () => {
    const finding: TranslationFinding = { id: "shop.buy", severity: "advisory", message: "longer than 12 characters" };
    const validator = scriptedValidator([finding]);
    const result = await translateCatalogEntries({ ...base, translator: scriptedTranslator([reply]), entries, validator });

    expect(result).toMatchObject({
      translations: new Map([
        ["shop.title", "Catálogo de primavera"],
        ["shop.buy", "Compre já agora mesmo"],
        ["shop.greeting", "Olá {{name}}"],
      ]),
      tokenFailures: [],
      batchCount: 1,
    });
    expect(outcomeFindings(result)).toEqual([finding]);
    expect(checkedIds(validator.inputs[0])).toEqual([
      ["shop.title", "Spring catalogue", "Catálogo de primavera"],
      ["shop.buy", "Buy now", "Compre já agora mesmo"],
      ["shop.greeting", "Hello {{name}}", "Olá {{name}}"],
    ]);
  });

  it("retries only the blocked message, with the finding as the correction", async () => {
    const translator = scriptedTranslator([reply, markerReply([["catalog:1", "Comprar"]])]);
    const validator = scriptedValidator([{ id: "shop.buy", severity: "blocking", message: "longer than 12 characters" }], []);
    const result = await translateCatalogEntries({ ...base, translator, entries, validator, maxRetries: 1 });

    expect(result.translations.get("shop.buy")).toBe("Comprar");
    expect(result.tokenFailures).toEqual([]);
    expect(outcomeFindings(result)).toEqual([]);
    expect(promptSegments(translator.calls[1]?.userPrompt ?? "").map(({ id }) => id)).toEqual(["catalog:1"]);
    expect(translator.calls[1]?.systemPrompt).toContain("Previous answer: Compre já agora mesmo\n  Problem: longer than 12 characters");
    expect(checkedIds(validator.inputs[1])).toEqual([["shop.buy", "Buy now", "Comprar"]]);
  });

  it("leaves a message that stays blocked out of the translations and reports it as a failure", async () => {
    const blocked: TranslationFinding = { id: "shop.buy", severity: "blocking", message: "longer than 12 characters" };
    const translator = scriptedTranslator([reply, markerReply([["catalog:1", "Compre já agora"]])]);
    const result = await translateUiStringsForLocale({
      ...base,
      translator,
      sourceDict: Object.fromEntries(entries.map(({ key, source }) => [key, source])),
      localeDict: {},
      validator: scriptedValidator([blocked], [blocked]),
      maxRetries: 1,
    });

    expect(result.dict).toEqual({ "shop.title": "Catálogo de primavera", "shop.greeting": "Olá {{name}}" });
    expect(result.tokenFailures).toEqual([{ key: "shop.buy", missing: [], spurious: [], problems: ["longer than 12 characters"] }]);
    expect(outcomeFindings(result)).toEqual([blocked]);

    // With the default `maxRetries: 0` a blocked message is not retried.
    const once = scriptedTranslator([reply]);
    const noRetry = await translateCatalogEntries({ ...base, translator: once, entries, validator: scriptedValidator([blocked]) });
    expect(once.calls).toHaveLength(1);
    expect(noRetry.translations.has("shop.buy")).toBe(false);
    expect(noRetry.tokenFailures).toEqual([{ key: "shop.buy", missing: [], spurious: [], problems: ["longer than 12 characters"] }]);
  });

  it("checks only messages that passed the message checks", async () => {
    const broken = markerReply([
      ["catalog:0", "Catálogo"],
      ["catalog:1", "Comprar"],
      ["catalog:2", "Olá"],
    ]);
    const translator = scriptedTranslator([broken, markerReply([["catalog:2", "Olá {{name}}"]])]);
    const validator = scriptedValidator();
    await translateCatalogEntries({ ...base, translator, entries, validator, maxRetries: 1 });
    expect(validator.inputs.map((input) => input.translations.map(({ segment }) => segment.id))).toEqual([
      ["shop.title", "shop.buy"],
      ["shop.greeting"],
    ]);
  });

  it("checks a message that missed a glossary entry only after its retry", async () => {
    const glossary = { ...EMPTY_GLOSSARY, preferredTranslations: { catalog: "catálogo" } };
    const terms: CatalogTranslationEntry[] = [
      { key: "shop.title", source: "Spring catalog" },
      { key: "shop.buy", source: "Buy now" },
    ];
    const translator = scriptedTranslator([
      markerReply([
        ["catalog:0", "Lista de primavera"],
        ["catalog:1", "Comprar"],
      ]),
      markerReply([["catalog:0", "O catálogo de primavera"]]),
    ]);
    const validator = scriptedValidator();
    await translateCatalogEntries({ ...base, glossary, translator, entries: terms, validator, maxRetries: 1 });
    expect(validator.inputs.map((input) => input.translations.map(({ segment }) => segment.id))).toEqual([["shop.buy"], ["shop.title"]]);
  });

  it("drops glossary warnings for a message the validator blocks", async () => {
    const glossary = { ...EMPTY_GLOSSARY, preferredTranslations: { buy: { translation: "comprar", warnOnly: true } } };
    const translator = scriptedTranslator([markerReply([["catalog:0", "Adquirir já"]])]);
    const validator = scriptedValidator([{ id: "shop.buy", severity: "blocking", message: "too formal" }]);
    const result = await translateCatalogEntries({
      ...base,
      glossary,
      translator,
      entries: [{ key: "shop.buy", source: "Buy now" }],
      validator,
    });
    expect(result.tokenFailures.map(({ key }) => key)).toEqual(["shop.buy"]);
    expect(keptWarnings(result)).toEqual(new Map());
  });

  it("changes nothing without a validator, or with one that finds nothing", async () => {
    const plain = scriptedTranslator([reply]);
    const checked = scriptedTranslator([reply]);
    const without = await translateCatalogEntries({ ...base, translator: plain, entries });
    const withEmpty = await translateCatalogEntries({ ...base, translator: checked, entries, validator: () => [] });

    expect(without).toMatchObject({ translations: withEmpty.translations, tokenFailures: [], batchCount: 1 });
    expect(outcomeFindings(without)).toEqual([]);
    expect(outcomeFindings(withEmpty)).toEqual([]);
    expect(checked.calls).toEqual(plain.calls);
  });

  it("fails the call when the validator throws, without retrying the provider", async () => {
    const translator = scriptedTranslator([reply, reply, reply]);
    const onRetry = vi.fn();
    const broken = new TypeError("wordlist unavailable");
    await expect(
      translateCatalogEntries({
        ...base,
        translator,
        entries,
        maxRetries: 2,
        onRetry,
        validator: () => {
          throw broken;
        },
      }),
    ).rejects.toBe(broken);
    expect(translator.calls).toHaveLength(1);
    expect(onRetry).not.toHaveBeenCalled();
  });

  it("passes the signal, and cancelling stops the call while the validator runs", async () => {
    const controller = new AbortController();
    const translator = scriptedTranslator([reply, reply]);
    const validator: TranslationValidator = ({ signal }) => {
      expect(signal).toBe(controller.signal);
      queueMicrotask(() => controller.abort(new Error("stopped")));
      return new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
    };
    await expect(
      translateCatalogEntries({ ...base, translator, entries, validator, maxRetries: 1, signal: controller.signal }),
    ).rejects.toThrow("stopped");
    expect(translator.calls).toHaveLength(1);
  });
});

describe("translateSegments with a validator: more paths", () => {
  const answers: Record<string, string> = { title: "Catálogo de primavera", button: "Compre já agora mesmo", note: "Entrega grátis" };
  const reply = markerReply([
    ["title", "Catálogo de primavera"],
    ["button", "Compre já agora mesmo"],
  ]);
  /** Answers every segment in the prompt from `answers`, so batches may arrive in any order. */
  const answerFromTable = ({ userPrompt }: { userPrompt: string }) =>
    markerReply(promptSegments(userPrompt).map(({ id }) => [id, answers[id] ?? id]));

  it("calls the validator once per pass with every segment when groups run in parallel batches", async () => {
    const three: Segment[] = [...segments, { id: "note", text: "Free delivery" }];
    const translator = scriptedTranslator([answerFromTable, answerFromTable, answerFromTable]);
    const finding: TranslationFinding = { id: "note", severity: "advisory", message: "informal" };
    const validator = scriptedValidator([finding]);
    const result = await translateSegments({
      ...base,
      maxRetries: 1,
      translator,
      segments: three,
      groups: three.map((segment) => [segment]),
      inputTokenBudget: 1,
      concurrency: 2,
      validator,
    });

    expect(result.batchCount).toBe(3);
    expect(translator.calls).toHaveLength(3);
    expect(validator.inputs).toHaveLength(1);
    expect(checkedIds(validator.inputs[0])?.map(([id]) => id)).toEqual(["title", "button", "note"]);
    expect(outcomeFindings(result)).toEqual([finding]);
  });

  it("resends a markup failure and a blocked segment together, and the recheck sees both", async () => {
    const mixed: Segment[] = [{ id: "a", text: "Read the <b>guide</b>", markup: "html" }, ...segments];
    const translator = scriptedTranslator([
      markerReply([
        ["a", "Leia o guia"],
        ["title", "Catálogo"],
        ["button", "Comprar"],
      ]),
      markerReply([
        ["a", "Leia o {{ps_1}}guia{{ps_2}}"],
        ["button", "Comprar já"],
      ]),
    ]);
    const validator = scriptedValidator([{ id: "button", severity: "blocking", message: "too informal" }], []);
    const result = await translateSegments({ ...base, maxRetries: 1, translator, segments: mixed, validator });

    expect(translator.calls).toHaveLength(2);
    expect(promptSegments(translator.calls[1]?.userPrompt ?? "").map(({ id }) => id)).toEqual(["a", "button"]);
    const correction = translator.calls[1]?.systemPrompt ?? "";
    expect(correction).toContain("- Segment a\n  Previous answer: Leia o guia");
    expect(correction).toContain("- Segment button\n  Previous answer: Comprar\n  Problem: too informal");
    expect(validator.inputs.map((input) => input.translations.map(({ segment }) => segment.id))).toEqual([
      ["title", "button"],
      ["a", "button"],
    ]);
    expect(result.translations.get("a")).toBe("Leia o <b>guia</b>");
    expect(result.translations.get("button")).toBe("Comprar já");
    expect(result.batchCount).toBe(2);
  });

  it("reports a markup segment that is still broken after the resend, not the validator's finding", async () => {
    const linked: Segment[] = [{ id: "a", text: "Read the <b>guide</b>", markup: "html" }, ...segments];
    const translator = scriptedTranslator([
      markerReply([
        ["a", "Leia o guia"],
        ["title", "Catálogo"],
        ["button", "Comprar"],
      ]),
      markerReply([
        ["a", "Leia o guia ainda"],
        ["button", "Comprar já"],
      ]),
    ]);
    const validator = scriptedValidator(
      [{ id: "button", severity: "blocking", message: "too informal" }],
      [{ id: "button", severity: "blocking", message: "still informal" }],
    );
    await expect(translateSegments({ ...base, maxRetries: 1, translator, segments: linked, validator })).rejects.toThrow(
      /model changed inline markup in 1 segment\(s\), first "a"/,
    );
    // The resend pass rechecks the resent segment that passed the markup check, never the one that didn't.
    expect(validator.inputs).toHaveLength(2);
    expect(checkedIds(validator.inputs[1])?.map(([id]) => id)).toEqual(["button"]);
  });

  it("joins several blocking messages for one id in the correction and keeps advisory ones out of it", async () => {
    const translator = scriptedTranslator([reply, markerReply([["button", "Comprar"]])]);
    const validator = scriptedValidator(
      [
        { id: "button", severity: "blocking", message: "too long" },
        { id: "button", severity: "advisory", message: "consider a verb" },
        { id: "button", severity: "blocking", message: "banned word" },
        { id: "title", severity: "advisory", message: "ok but dull" },
      ],
      [{ id: "button", severity: "advisory", message: "short now" }],
    );
    const result = await translateSegments({ ...base, maxRetries: 1, translator, segments, validator });

    const prompt = translator.calls[1]?.systemPrompt ?? "";
    expect(prompt).toContain("Problem: too long; banned word");
    expect(prompt).not.toContain("consider a verb");
    expect(outcomeFindings(result)).toEqual([
      { id: "title", severity: "advisory", message: "ok but dull" },
      { id: "button", severity: "advisory", message: "short now" },
    ]);
  });

  it("accepts a validator that returns a plain array", async () => {
    const finding: TranslationFinding = { id: "title", severity: "advisory", message: "x", rule: "r" };
    const result = await translateSegments({
      ...base,
      maxRetries: 1,
      translator: scriptedTranslator([reply]),
      segments,
      validator: () => [finding],
    });
    expect(outcomeFindings(result)).toEqual([finding]);
  });

  it("returns an empty findings list for no segments, without calling the validator", async () => {
    const validator = vi.fn<TranslationValidator>(() => []);
    const result = await translateSegments({ ...base, maxRetries: 1, translator: scriptedTranslator([]), segments: [], validator });
    expect(result).toEqual({ translations: new Map(), batchCount: 0, outcomes: new Map(), usage: new Map() });
    expect(validator).not.toHaveBeenCalled();
  });
});

describe("catalog translation with a validator: more paths", () => {
  const entries = [
    { key: "shop.title", source: "Spring catalogue" },
    { key: "shop.buy", source: "Buy now" },
    { key: "shop.greeting", source: "Hello {{name}}" },
  ];
  const reply = markerReply([
    ["catalog:0", "Catálogo de primavera"],
    ["catalog:1", "Compre já agora mesmo"],
    ["catalog:2", "Olá {{name}}"],
  ]);

  it("validates each request batch and collects the findings from all of them", async () => {
    const byId: Record<string, string> = { "catalog:0": "Catálogo", "catalog:1": "Comprar", "catalog:2": "Olá {{name}}" };
    const answer = ({ userPrompt }: { userPrompt: string }) =>
      markerReply(promptSegments(userPrompt).map(({ id }) => [id, byId[id] ?? id]));
    const translator = scriptedTranslator([answer, answer, answer]);
    const validator = vi.fn(({ translations }: TranslationValidatorInput) =>
      translations.map(({ segment }): TranslationFinding => ({ id: segment.id, severity: "advisory", message: "seen" })),
    );
    const result = await translateCatalogEntries({ ...base, translator, entries, validator, maxSegmentsPerBatch: 1 });

    expect(result.batchCount).toBe(3);
    expect(validator.mock.calls.map(([input]) => input.translations.map(({ segment }) => segment.id))).toEqual([
      ["shop.title"],
      ["shop.buy"],
      ["shop.greeting"],
    ]);
    expect(outcomeFindings(result).map(({ id }) => id)).toEqual(["shop.title", "shop.buy", "shop.greeting"]);
  });

  it("drops a blocked message's findings when its retry then fails a message check", async () => {
    const translator = scriptedTranslator([reply, markerReply([["catalog:2", "Olá"]])]);
    const advisory: TranslationFinding = { id: "shop.title", severity: "advisory", message: "dull" };
    const validator = scriptedValidator([advisory, { id: "shop.greeting", severity: "blocking", message: "too formal" }]);
    const result = await translateCatalogEntries({ ...base, translator, entries, validator, maxRetries: 1 });

    expect(validator.inputs).toHaveLength(1);
    expect(result.tokenFailures).toMatchObject([{ key: "shop.greeting", missing: ["name"] }]);
    expect(result.translations.has("shop.greeting")).toBe(false);
    expect(outcomeFindings(result)).toEqual([advisory]);
  });

  it("joins several blocking messages for one key in the correction", async () => {
    const translator = scriptedTranslator([reply, markerReply([["catalog:1", "Comprar"]])]);
    const validator = scriptedValidator(
      [
        { id: "shop.buy", severity: "blocking", message: "too long" },
        { id: "shop.buy", severity: "advisory", message: "consider a verb" },
        { id: "shop.buy", severity: "blocking", message: "banned word" },
      ],
      [],
    );
    const result = await translateCatalogEntries({ ...base, translator, entries, validator, maxRetries: 1 });

    expect(translator.calls[1]?.systemPrompt).toContain("Problem: too long; banned word");
    expect(translator.calls[1]?.systemPrompt).not.toContain("consider a verb");
    expect(outcomeFindings(result)).toEqual([]);
    expect(result.translations.get("shop.buy")).toBe("Comprar");
  });

  it("accepts a plain-array validator, and returns empty findings when every message is already filled", async () => {
    const finding: TranslationFinding = { id: "shop.title", severity: "advisory", message: "x" };
    const result = await translateCatalogEntries({ ...base, translator: scriptedTranslator([reply]), entries, validator: () => [finding] });
    expect(outcomeFindings(result)).toEqual([finding]);

    const filled = await translateUiStringsForLocale({
      ...base,
      translator: scriptedTranslator([]),
      sourceDict: { "shop.title": "Spring catalogue" },
      localeDict: { "shop.title": "Catálogo" },
      validator: () => [],
    });
    expect(filled).toEqual({
      dict: { "shop.title": "Catálogo" },
      filled: [],
      tokenFailures: [],
      batchCount: 0,
      outcomes: new Map(),
      usage: new Map(),
    });
  });

  it("checks icu messages after unused plural branches are removed", async () => {
    const source = "{count, plural, one {# item} other {# items}}";
    const answer = "{count, plural, one {# artigo} few {# artigos?} other {# artigos}}";
    const validator = scriptedValidator([{ id: "cart.count", severity: "advisory", message: "ok" }]);
    const result = await translateCatalogEntries({
      ...base,
      translator: scriptedTranslator([markerReply([["catalog:0", answer]])]),
      entries: [{ key: "cart.count", source }],
      messageSyntax: "icu",
      validator,
    });

    const cleaned = "{count, plural, one {# artigo} other {# artigos}}";
    expect(checkedIds(validator.inputs[0])).toEqual([["cart.count", source, cleaned]]);
    expect(result.translations.get("cart.count")).toBe(cleaned);
    expect(outcomeFindings(result)).toHaveLength(1);
  });
});
