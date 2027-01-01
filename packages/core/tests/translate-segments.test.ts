import { describe, expect, it, vi } from "vitest";

import {
  CheckpointError,
  EMPTY_GLOSSARY,
  PermanentProviderError,
  translateSegments,
  type Segment,
  type TranslateSegmentsOptions,
  type TranslationCheckpoint,
  type Translator,
} from "../src/index.js";

const segment = (id: string, text: string): Segment => ({ id, text });

function responseFor(ids: string[]): string {
  return ids.map((id) => `@@${id}@@\nTR:${id}`).join("\n\n");
}

function makeEchoTranslator(): Translator & { calls: string[][]; systemPrompts: string[] } {
  const translator = {
    modelId: "stub/echo",
    calls: [] as string[][],
    systemPrompts: [] as string[],
    async translate(systemPrompt: string, userPrompt: string) {
      const ids = [...userPrompt.matchAll(/^@@([^@\n]+?)@@\s*$/gm)].map((match) => match[1]!.trim());
      translator.calls.push(ids);
      translator.systemPrompts.push(systemPrompt);
      return responseFor(ids);
    },
  };
  return translator;
}

const commonOptions = {
  glossary: EMPTY_GLOSSARY,
  sourceLocale: "en-US",
  targetLocale: "pt-BR",
};

describe("translateSegments", () => {
  it("uses one batch by default and short-circuits empty input", async () => {
    const translator = makeEchoTranslator();
    const translated = await translateSegments({
      ...commonOptions,
      translator,
      segments: [segment("a", "alpha"), segment("b", "beta")],
    });
    expect(translator.calls).toEqual([["a", "b"]]);
    expect(translated.batchCount).toBe(1);
    expect([...translated.translations]).toEqual([
      ["a", "TR:a"],
      ["b", "TR:b"],
    ]);

    const empty = await translateSegments({ ...commonOptions, translator, segments: [] });
    expect(empty).toEqual({ translations: new Map(), batchCount: 0, outcomes: new Map(), usage: new Map() });
    expect(translator.calls).toHaveLength(1);
  });

  it("dispatches forced batches sequentially and merges results", async () => {
    const translator = makeEchoTranslator();
    const first = [segment("a", "hello"), segment("b", "world")];
    const second = [segment("c", "hello"), segment("d", "world")];
    const translated = await translateSegments({
      ...commonOptions,
      translator,
      segments: [...first, ...second],
      groups: [first, second],
      inputTokenBudget: 7,
    });
    expect(translator.calls).toEqual([
      ["a", "b"],
      ["c", "d"],
    ]);
    expect(translated.batchCount).toBe(2);
    expect([...translated.translations.keys()]).toEqual(["a", "b", "c", "d"]);
  });

  it("runs up to `concurrency` batches at once and cancels the rest after a failure", async () => {
    const groups = ["a", "b", "c", "d"].map((id) => [segment(id, "hello world")]);
    let inFlight = 0;
    let peak = 0;
    const signals: AbortSignal[] = [];
    const translator: Translator = {
      modelId: "stub/slow",
      async translate(_systemPrompt, userPrompt, signal) {
        const id = /^@@([^@\n]+?)@@/m.exec(userPrompt)?.[1] ?? "";
        if (signal !== undefined) signals.push(signal);
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        if (id === "b") throw new PermanentProviderError("bad request");
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlight -= 1;
        return responseFor([id]);
      },
    };

    await expect(
      translateSegments({ ...commonOptions, translator, segments: groups.flat(), groups, inputTokenBudget: 4, concurrency: 2 }),
    ).rejects.toThrow("bad request");
    expect(peak).toBe(2);
    // "a" was in flight when "b" failed; "c" and "d" never started.
    expect(signals).toHaveLength(2);
    expect(signals.every((batchSignal) => batchSignal.aborted)).toBe(true);

    const echo = makeEchoTranslator();
    const translated = await translateSegments({
      ...commonOptions,
      translator: echo,
      segments: groups.flat(),
      groups,
      inputTokenBudget: 4,
      concurrency: 3,
    });
    expect(translated.batchCount).toBe(4);
    expect([...translated.translations.keys()].sort()).toEqual(["a", "b", "c", "d"]);
  });

  describe("one batch sent alone, with its whole sections in glossaryContext", () => {
    const rule = { category: "tone", instruction: "Be brief", when: { pattern: "gadget" } };
    const options = {
      ...commonOptions,
      glossary: { ...EMPTY_GLOSSARY, preferredTranslations: { widget: "peca", gadget: "aparelho", gizmo: "coisa" }, styleRules: [rule] },
      inputTokenBudget: 20,
      partialResults: true,
    };
    const markdown = (id: string, text: string): Segment => ({ id, text, markup: "markdown" });
    const sections = [
      [
        markdown("a1", "The widget opens the garden gate from inside."),
        markdown("a2", "Nothing in here is on any of the lists at all."),
        // Only in the address, which the model never sees.
        markdown("a3", "Read [the page](https://example.com/gizmo) first, and then the rest."),
        markdown("a4", "A gadget."),
      ],
      [markdown("b1", "A gizmo.")],
      [markdown("c1", "Neither.")],
    ];

    /** The requests, each with the segments it carries. */
    const requestsOf = async (own: Pick<TranslateSegmentsOptions, "segments" | "groups" | "glossaryContext">) => {
      const requests: { ids: string[]; prompt: string }[] = [];
      const translator: Translator = { modelId: "stub/none", translate: async () => Promise.reject(new Error("not sent")) };
      await translateSegments({
        ...options,
        ...own,
        translator,
        onBatchAttempt: ({ segments, systemPrompt, userPrompt }) =>
          void requests.push({ ids: segments.map(({ id }) => id), prompt: `${systemPrompt}\n${userPrompt}` }),
      });
      return requests;
    };
    const segments = sections.flat();
    const alone = async (ids: string[], glossaryContext?: Segment[][]) =>
      requestsOf({ segments: segments.filter(({ id }) => ids.includes(id)), glossaryContext });

    it("makes the same requests as one call for everything", async () => {
      const together = await requestsOf({ segments, groups: sections });
      // A long section in several batches, whose last one also holds the sections after it.
      expect(together.map(({ ids }) => ids)).toEqual([["a1"], ["a2"], ["a3"], ["a4", "b1", "c1"]]);
      for (const request of together) expect(await alone(request.ids, sections)).toEqual([request]);
    });

    it("sends guidance that only another part of the section needs, and none for an address", async () => {
      const [request] = await alone(["a2"], sections);
      for (const guidance of ["widget", "gadget", "Be brief"]) expect(request?.prompt).toContain(guidance);
      expect(request?.prompt).not.toContain("gizmo");
      expect((await alone(["a2"]))[0]?.prompt).not.toContain("widget");
    });

    it("keeps each section's guidance to its own segments", async () => {
      const [request] = await alone(["a4", "b1", "c1"], sections);
      expect(request?.prompt).toContain('widget -> peca [only: "a4"]');
      expect(request?.prompt).toContain('gizmo -> coisa [only: "b1"]');
    });
  });

  it("refuses a glossaryContext with one id twice, before any call", async () => {
    const translator = makeEchoTranslator();
    const [a, again] = [segment("a", "widget"), segment("a", "gizmo")];
    const twice = translateSegments({ ...commonOptions, translator, segments: [a], glossaryContext: [[a], [again]], partialResults: true });
    await expect(twice).rejects.toThrow('duplicate segment id "a"');
    expect(translator.calls).toHaveLength(0);
  });

  it("refuses a segment that isn't in glossaryContext, before any call", async () => {
    const translator = makeEchoTranslator();
    const [known, unknown] = [segment("a", "hello"), segment("b", "world")];
    const options = { ...commonOptions, translator, glossaryContext: [[known]] };
    await expect(translateSegments({ ...options, segments: [known, unknown] })).rejects.toThrow(
      "must be in one of the sections in glossaryContext",
    );
    expect(translator.calls).toEqual([]);
    await translateSegments({ ...options, segments: [known] });
  });

  it("refuses to continue from a checkpoint made with another glossaryContext", async () => {
    const translator = makeEchoTranslator();
    const segments = [segment("a", "hello")];
    const saved: TranslationCheckpoint[] = [];
    const translate = (glossaryContext?: Segment[][], continueFrom?: TranslationCheckpoint) =>
      translateSegments({
        ...commonOptions,
        translator,
        segments,
        glossaryContext,
        onCheckpoint: (checkpoint) => void saved.push(checkpoint),
        continueFrom,
      });
    const section = [[...segments, segment("b", "world")]];
    await translate(section);
    const checkpoint = saved.at(-1);
    await translate(structuredClone(section), checkpoint);
    const others = [
      undefined,
      [segments],
      [[...segments, segment("b", "moon")]],
      [[...segments, { ...segment("b", "world"), markup: "html" as const }]],
    ];
    for (const other of others) await expect(translate(other, checkpoint)).rejects.toThrow(CheckpointError);
    expect(translator.calls).toHaveLength(1);
  });

  it("rejects groups that omit segments", async () => {
    const translator = makeEchoTranslator();
    const segments = [segment("a", "hello"), segment("b", "world")];

    await expect(translateSegments({ ...commonOptions, translator, segments, groups: [[segments[0]!]] })).rejects.toThrow(
      "flat(groups) must equal segments",
    );
    expect(translator.calls).toHaveLength(0);
  });

  it("rejects duplicate IDs across batches", async () => {
    const translator = makeEchoTranslator();
    const segments = [segment("same", "first"), segment("same", "second")];

    await expect(translateSegments({ ...commonOptions, translator, segments, groups: [[segments[0]!], [segments[1]!]] })).rejects.toThrow(
      'duplicate segment id "same"',
    );
    expect(translator.calls).toHaveLength(0);
  });

  it("adds document context to every batch", async () => {
    const translator = makeEchoTranslator();
    const groups = [[segment("a", "hello")], [segment("b", "world")]];
    await translateSegments({
      ...commonOptions,
      translator,
      segments: groups.flat(),
      groups,
      inputTokenBudget: 4,
      documentContext: "Title: Example",
    });
    expect(translator.systemPrompts).toHaveLength(2);
    expect(translator.systemPrompts.every((prompt) => prompt.includes("DOCUMENT CONTEXT") && prompt.includes("Title: Example"))).toBe(true);
  });

  it("keeps retries inside the failing batch", async () => {
    const translate = vi
      .fn()
      .mockRejectedValueOnce(new Error("503"))
      .mockResolvedValueOnce(responseFor(["a"]))
      .mockResolvedValueOnce(responseFor(["b"]));
    const groups = [[segment("a", "first")], [segment("b", "second")]];
    const translated = await translateSegments({
      ...commonOptions,
      translator: { modelId: "stub/retry", translate },
      segments: groups.flat(),
      groups,
      inputTokenBudget: 4,
      maxRetries: 1,
    });
    expect(translate).toHaveBeenCalledTimes(3);
    expect(translated.batchCount).toBe(2);
  });

  it("stops before later batches after a permanent failure", async () => {
    const translate = vi.fn().mockRejectedValue(new PermanentProviderError("401"));
    const groups = [[segment("a", "first")], [segment("b", "second")]];
    await expect(
      translateSegments({
        ...commonOptions,
        translator: { modelId: "stub/permanent", translate },
        segments: groups.flat(),
        groups,
        inputTokenBudget: 4,
        maxRetries: 2,
      }),
    ).rejects.toThrow("401");
    expect(translate).toHaveBeenCalledOnce();
  });

  it("honors cancellation before and between batches", async () => {
    const before = new AbortController();
    before.abort(new Error("cancelled"));
    const translator = makeEchoTranslator();
    await expect(
      translateSegments({ ...commonOptions, translator, segments: [segment("a", "first")], signal: before.signal }),
    ).rejects.toThrow();
    expect(translator.calls).toHaveLength(0);

    const between = new AbortController();
    const translate = vi.fn().mockImplementationOnce(async () => {
      between.abort(new Error("cancelled"));
      return responseFor(["a"]);
    });
    const groups = [[segment("a", "first")], [segment("b", "second")]];
    await expect(
      translateSegments({
        ...commonOptions,
        translator: { modelId: "stub/abort", translate },
        segments: groups.flat(),
        groups,
        inputTokenBudget: 4,
        signal: between.signal,
      }),
    ).rejects.toThrow();
    expect(translate).toHaveBeenCalledOnce();
  });
});

describe("partial results across batches", () => {
  const markupSegment = (id: string): Segment => ({ id, text: `see <b>${id}</b>`, markup: "html" });
  const promptIds = (userPrompt: string): string[] => [...userPrompt.matchAll(/^@@([^@\n]+?)@@\s*$/gm)].map((match) => match[1]!.trim());

  /** Keeps the placeholders of every segment except those in `broken`, and drops them for those. */
  function translatorBreaking(broken: (id: string, call: number) => boolean) {
    const calls: string[][] = [];
    const translator: Translator = {
      modelId: "stub/markup",
      async translate(_system, user) {
        calls.push(promptIds(user));
        const call = calls.length;
        const texts = new Map([...user.matchAll(/^@@([^@\n]+?)@@\s*\n(.*)$/gm)].map((match) => [match[1]!.trim(), match[2]!]));
        return promptIds(user)
          .map((id) => `@@${id}@@\n${broken(id, call) ? "plain text" : `TR:${texts.get(id) ?? ""}`}`)
          .join("\n\n");
      },
    };
    return { translator, calls };
  }

  it("keeps every other batch's checked translation when concurrent batches have failures", async () => {
    const ids = ["g1", "bad1", "g2", "bad2", "g3"];
    const groups = ids.map((id) => [markupSegment(id)]);
    const { translator, calls } = translatorBreaking((id) => id.startsWith("bad"));
    const { translations, outcomes } = await translateSegments({
      ...commonOptions,
      maxRetries: 1,
      translator,
      segments: groups.flat(),
      groups,
      inputTokenBudget: 4,
      concurrency: 3,
      partialResults: true,
    });

    expect([...(outcomes ?? [])].filter(([, { status }]) => status === "failed").map(([id]) => id)).toEqual(["bad1", "bad2"]);
    expect([...translations.keys()].sort()).toEqual(["g1", "g2", "g3"]);
    // Passed segments come back with their real markup restored, not as placeholders.
    expect(translations.get("g2")).toBe("TR:see <b>g2</b>");
    // One request per segment, then a resend of only the two failures.
    expect(calls.slice(ids.length).flat().sort()).toEqual(["bad1", "bad2"]);
  });

  it("keeps a segment the resend fixed, and drops only the ones still wrong", async () => {
    const groups = ["ok", "fixed", "stuck"].map((id) => [markupSegment(id)]);
    // `fixed` fails the first pass only; `stuck` fails both.
    const { translator, calls } = translatorBreaking((id, call) => id === "stuck" || (id === "fixed" && call <= 3));
    const { translations, outcomes } = await translateSegments({
      ...commonOptions,
      maxRetries: 1,
      translator,
      segments: groups.flat(),
      groups,
      inputTokenBudget: 4,
      concurrency: 2,
      partialResults: true,
    });

    expect(outcomes?.get("stuck")).toMatchObject({ status: "failed", attempts: 2 });
    expect(Object.fromEntries(translations)).toEqual({ ok: "TR:see <b>ok</b>", fixed: "TR:see <b>fixed</b>" });
    expect(calls.slice(3).flat().sort()).toEqual(["fixed", "stuck"]);
  });
});
