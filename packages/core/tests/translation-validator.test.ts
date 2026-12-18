import { describe, expect, it, vi } from "vitest";

import { translateCatalogEntries, translateUiStringsForLocale } from "../src/catalog/translate.js";
import {
  EMPTY_GLOSSARY,
  translateSegments,
  type Segment,
  type TranslationFinding,
  type TranslationValidator,
  type TranslationValidatorInput,
} from "../src/index.js";
import { markerReply, promptSegments, scriptedTranslator } from "./fixtures/engine/fakes.js";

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
      translator: scriptedTranslator([reply]),
      segments,
      validator,
      signal: controller.signal,
    });

    expect(result).toEqual({
      translations: new Map([
        ["title", "Catálogo de primavera"],
        ["button", "Compre já agora mesmo"],
      ]),
      batchCount: 1,
      findings: [finding],
    });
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
    const result = await translateSegments({ ...base, translator, segments, validator });

    expect(result.translations.get("button")).toBe("Comprar");
    expect(result.findings).toEqual([]);
    expect(promptSegments(translator.calls[1]?.userPrompt ?? "").map(({ id }) => id)).toEqual(["button"]);
    expect(translator.calls[1]?.systemPrompt).toContain(
      "- Segment button\n  Previous answer: Compre já agora mesmo\n  Problem: longer than 12 characters",
    );
    expect(checkedIds(validator.inputs[1])).toEqual([["button", "Buy now", "Comprar"]]);

    const stubborn = scriptedTranslator([reply, markerReply([["button", "Compre já agora"]])]);
    await expect(
      translateSegments({ ...base, translator: stubborn, segments, validator: scriptedValidator([blocked], [blocked]) }),
    ).rejects.toThrow('[polystella] translation validator blocked 1 segment(s) after a resend, first "button": longer than 12 characters');
  });

  it("quotes the masked answer, not the restored markup, when it resends a blocked segment", async () => {
    const linked: Segment[] = [{ id: "a", text: 'Read the <a href="https://docs.example/guide">guide</a>', markup: "html" }];
    const translator = scriptedTranslator([
      markerReply([["a", "Leia o {{ps_1}}manual{{ps_2}}"]]),
      markerReply([["a", "Leia o {{ps_1}}guia{{ps_2}}"]]),
    ]);
    const validator = scriptedValidator([{ id: "a", severity: "blocking", message: 'say "guia"' }], []);
    const result = await translateSegments({ ...base, translator, segments: linked, validator });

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
    await translateSegments({ ...base, translator, segments: mixed, validator });
    expect(validator.inputs.map((input) => input.translations.map(({ segment }) => segment.id))).toEqual([["title", "button"], ["a"]]);
  });

  it("is not called when the reply's markers are wrong", async () => {
    const validator = vi.fn<TranslationValidator>(() => []);
    await expect(translateSegments({ ...base, translator: scriptedTranslator(["no markers"]), segments, validator })).rejects.toThrow();
    expect(validator).not.toHaveBeenCalled();
  });

  it("changes nothing without a validator, or with one that finds nothing", async () => {
    const plain = scriptedTranslator([reply]);
    const checked = scriptedTranslator([reply]);
    const without = await translateSegments({ ...base, translator: plain, segments });
    const withEmpty = await translateSegments({ ...base, translator: checked, segments, validator: () => [] });

    expect(without).toEqual({ translations: withEmpty.translations, batchCount: 1 });
    expect("findings" in without).toBe(false);
    expect(withEmpty.findings).toEqual([]);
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
      translateSegments({ ...base, translator: scriptedTranslator([reply]), segments, validator, signal: controller.signal }),
    ).rejects.toThrow("stopped");
    expect(seen?.aborted).toBe(true);

    const late = new AbortController();
    const ignoresSignal: TranslationValidator = () => {
      late.abort(new Error("stopped late"));
      return [];
    };
    await expect(
      translateSegments({ ...base, translator: scriptedTranslator([reply]), segments, validator: ignoresSignal, signal: late.signal }),
    ).rejects.toThrow("stopped late");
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

    expect(result).toEqual({
      translations: new Map([
        ["shop.title", "Catálogo de primavera"],
        ["shop.buy", "Compre já agora mesmo"],
        ["shop.greeting", "Olá {{name}}"],
      ]),
      tokenFailures: [],
      batchCount: 1,
      findings: [finding],
    });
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
    expect(result.findings).toEqual([]);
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
    expect(result.findings).toEqual([blocked]);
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

  it("changes nothing without a validator, or with one that finds nothing", async () => {
    const plain = scriptedTranslator([reply]);
    const checked = scriptedTranslator([reply]);
    const without = await translateCatalogEntries({ ...base, translator: plain, entries });
    const withEmpty = await translateCatalogEntries({ ...base, translator: checked, entries, validator: () => [] });

    expect(without).toEqual({ translations: withEmpty.translations, tokenFailures: [], batchCount: 1 });
    expect("findings" in without).toBe(false);
    expect(withEmpty.findings).toEqual([]);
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
