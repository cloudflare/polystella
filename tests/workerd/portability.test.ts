import { jsonAdapter, markdownAdapter } from "@cloudflare/polystella-core/adapters";
import {
  buildBatchPrompt,
  buildPrompt,
  EMPTY_GLOSSARY,
  ModelUnavailableError,
  packGroupsIntoBatches,
  parseGlossaryBundle,
  parseResponse,
  selectApplicableGlossary,
  translateBatch,
  translateSegments,
  type Segment,
  type TranslationCheckpoint,
  type Translator,
} from "@cloudflare/polystella-core";
import { buildTranslateFn, formatMessage } from "@cloudflare/polystella-core/catalog";
import { extractTokens, translateCatalogEntries } from "@cloudflare/polystella-core/catalog/translate";
import { createWorkersAIBindingTranslator, createWorkersAIHttpTranslator } from "@cloudflare/polystella-core/providers/workers-ai";
import { d1, r2 } from "@cloudflare/polystella-constellation/cloudflare";
import { matchExamples, modelCatalog, resolveModelSettings } from "@cloudflare/polystella-constellation";
import { type Constellation, createConstellation } from "@cloudflare/polystella-constellation/server";
import { SELF, env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";

import { OUTPUT_CHECK_CASES, outputCheckOutcome } from "../../packages/core/tests/glossary-output-cases.js";
import { previewing, readingEverything } from "../../packages/constellation/tests/fixtures.js";

const segment: Segment = { id: "body:0", text: "Hello" };

describe("core in workerd", () => {
  it("resolves catalogs and extracts interpolation tokens", () => {
    const translate = buildTranslateFn({ greeting: "Ola, {{name}}" });

    expect(translate("greeting", { name: "Diogo" })).toBe("Ola, Diogo");
    expect(extractTokens("Ola, {{name}}")).toEqual(new Set(["name"]));
  });

  it("parses a glossary bundle without nodejs_compat", () => {
    const bundle = parseGlossaryBundle(
      { project: "blog", source: "web", release: 12, locales: { "de-DE": { doNotTranslate: ["Workers"] } } },
      "test",
    );

    expect(bundle).toEqual({
      project: "blog",
      source: "web",
      release: 12,
      locales: { "de-DE": { ...EMPTY_GLOSSARY, doNotTranslate: ["Workers"] } },
    });
  });

  it("formats ICU plurals and numbers without nodejs_compat", () => {
    const files = "{{n, plural, one {# plik} few {# pliki} many {# plików} other {# pliku}}}";

    expect(formatMessage(files, { n: 5 }, "pl")).toBe("5 plików");
    expect(formatMessage("{{pct, number, ::percent}}", { pct: 0.5 }, "en")).toBe("50%");
  });

  it("stops after an answer and continues from the saved checkpoint", async () => {
    const segments: Segment[] = ["One", "Two"].map((text, index) => ({ id: `body:${index}`, text }));
    const asked: string[] = [];
    const translator: Translator = {
      modelId: "test-model",
      translate: async (_system, user) => {
        const id = segments.find((candidate) => user.includes(`@@${candidate.id}@@`))?.id ?? "";
        asked.push(id);
        return `@@${id}@@\nPT ${id}`;
      },
    };
    const options = { translator, segments, glossary: EMPTY_GLOSSARY, sourceLocale: "en", targetLocale: "pt-PT", inputTokenBudget: 1 };
    let saved = "";
    const stop = new Error("stop");
    const onCheckpoint = (checkpoint: TranslationCheckpoint) => {
      saved = JSON.stringify(checkpoint);
      if (checkpoint.unanswered === undefined) throw stop;
    };
    await expect(translateSegments({ ...options, onCheckpoint })).rejects.toBe(stop);
    const continueFrom = JSON.parse(saved) as TranslationCheckpoint;
    const { translations } = await translateSegments({ ...options, continueFrom });
    expect(asked).toEqual(["body:0", "body:1"]);
    expect(Object.fromEntries(translations)).toEqual({ "body:0": "PT body:0", "body:1": "PT body:1" });
  });

  it("translates selected catalog entries", async () => {
    const result = await translateCatalogEntries({
      translator: { modelId: "test", translate: async () => "@@catalog:0@@\nOla" },
      glossary: EMPTY_GLOSSARY,
      entries: [{ key: "greeting", source: "Hello" }],
      sourceLocale: "en-US",
      targetLocale: "pt-BR",
    });

    expect(result.translations.get("greeting")).toBe("Ola");
  });

  it("sends the document context and caller instructions on both paths, escaping a lone surrogate", async () => {
    const sent: string[] = [];
    const translator: Translator = {
      modelId: "test/texts",
      translate: async (system, user) => {
        sent.push(system);
        return user.includes("@@catalog:0@@") ? "@@catalog:0@@\nOla {{name}}" : "@@body:0@@\nOla";
      },
    };
    const texts = { documentContext: "About the bakery", callerInstructions: "Be warm \ud800" };
    const options = { ...texts, translator, glossary: EMPTY_GLOSSARY, sourceLocale: "en", targetLocale: "pt-PT" };

    await translateSegments({ ...options, segments: [segment] });
    await translateCatalogEntries({ ...options, entries: [{ key: "greeting", source: "Hello {{name}}" }] });

    expect(sent).toHaveLength(2);
    for (const system of sent) {
      expect(system).toContain("About the bakery");
      expect(system).toContain('"Be warm \\ud800"');
    }
    expect(sent[1]).toContain("PLACEHOLDER AND PLURAL RULES (always apply):");
    expect(sent[0]).not.toContain("PLACEHOLDER AND PLURAL RULES");
  });

  it("checks glossary terms in translations exactly as on Node", async () => {
    for (const check of OUTPUT_CHECK_CASES) {
      expect(await outputCheckOutcome(check, translateSegments, EMPTY_GLOSSARY), check.name).toBe(check.expected);
    }
  });

  it("scopes glossary guidance to the messages that use it", () => {
    const glossary = { ...EMPTY_GLOSSARY, doNotTranslate: ["Ledger"], preferredTranslations: { draft: "rascunho" } };
    const segments: Segment[] = [
      { id: "save", text: "Save to the Ledger" },
      { id: "discard", text: "Discard the draft", context: "Button that deletes the Ledger draft" },
    ];
    const { systemPrompt } = buildBatchPrompt({ segments, glossary, sourceLocale: "en", targetLocale: "pt-PT" });

    expect(systemPrompt).toContain('- Ledger [only: "save"]');
    expect(systemPrompt).toContain('- draft -> rascunho [only: "discard"]');
    expect(selectApplicableGlossary(glossary, [segments[1] ?? segment], { sourceLocale: "en" })).toEqual({
      doNotTranslate: [],
      preferredTranslations: { draft: "rascunho" },
      styleRules: [],
      notes: "",
    });
  });

  it("builds prompts and parses marker responses", () => {
    const prompt = buildPrompt({
      segments: [segment],
      glossary: EMPTY_GLOSSARY,
      sourceLocale: "en-US",
      targetLocale: "pt-BR",
    });

    expect(prompt.systemPrompt).toContain("Brazilian Portuguese (pt-BR)");
    expect(prompt.userPrompt).toContain("@@body:0@@\nHello");
    expect(parseResponse("@@body:0@@\nOla", [segment.id]).get(segment.id)).toBe("Ola");
  });

  it("batches without losing reference identity or order", () => {
    const second: Segment = { id: "body:1", text: "World" };
    const batches = packGroupsIntoBatches([[segment], [second]], { inputTokenBudget: 4 });

    expect(batches.flat()).toEqual([segment, second]);
    expect(batches.flat()[0]).toBe(segment);
    expect(batches.flat()[1]).toBe(second);
  });

  it("retries parse failures and honors cancellation", async () => {
    let attempts = 0;
    const result = await translateBatch({
      translator: {
        modelId: "test",
        translate: async () => (++attempts === 1 ? "invalid @@" : "@@body:0@@\nOla"),
      },
      segments: [segment],
      glossary: EMPTY_GLOSSARY,
      sourceLocale: "en-US",
      targetLocale: "pt-BR",
      maxRetries: 1,
    });
    expect(result.get(segment.id)).toBe("Ola");
    expect(attempts).toBe(2);

    const controller = new AbortController();
    controller.abort(new Error("cancelled"));
    await expect(
      translateBatch({
        translator: { modelId: "test", translate: async () => "@@body:0@@\nignored" },
        segments: [segment],
        glossary: EMPTY_GLOSSARY,
        sourceLocale: "en-US",
        targetLocale: "pt-BR",
        signal: controller.signal,
      }),
    ).rejects.toThrow("cancelled");
  });

  it("keeps accepted messages, resends only the failed one and reports each outcome", async () => {
    const prompts: string[] = [];
    const catalog = await translateCatalogEntries({
      translator: {
        modelId: "test/outcomes",
        translate: async (_system, user, _signal, onResponse) => {
          prompts.push(user);
          onResponse?.({ inputTokens: 10, outputTokens: 4 });
          return prompts.length === 1 ? "@@catalog:0@@\nGuardar\n\n@@catalog:1@@\nOla" : "@@catalog:1@@\nOla {{name}}";
        },
      },
      glossary: EMPTY_GLOSSARY,
      entries: [
        { key: "save", source: "Save" },
        { key: "greeting", source: "Hello {{name}}" },
      ],
      sourceLocale: "en-US",
      targetLocale: "pt-BR",
      maxRetries: 1,
    });
    expect(prompts[1]).not.toContain("catalog:0");
    expect([...(catalog.outcomes?.values() ?? [])].map(({ status, attempts }) => [status, attempts])).toEqual([
      ["translated", 1],
      ["translated", 2],
    ]);
    expect(catalog.usage?.get("test/outcomes")).toMatchObject({ calls: 2, inputTokens: 20, outputTokens: 8 });

    const segments: Segment[] = [
      { id: "ok", text: "Read" },
      { id: "cut", text: "Read <b>this</b>", markup: "html" },
    ];
    const partial = await translateSegments({
      translator: { modelId: "test/outcomes", translate: async () => "@@ok@@\nLeia\n\n@@cut@@\nLeia isto" },
      segments,
      glossary: EMPTY_GLOSSARY,
      sourceLocale: "en-US",
      targetLocale: "pt-BR",
      partialResults: true,
    });
    expect([...partial.translations]).toEqual([["ok", "Leia"]]);
    expect(partial.outcomes?.get("cut")).toMatchObject({
      status: "failed",
      codes: ["MARKUP_MISMATCH"],
      attempts: 1,
      modelId: "test/outcomes",
    });
  });

  it("reports failure codes, and fails an over-sized segment or message unsent, with partial results", async () => {
    const sent: string[] = [];
    const translator: Translator = {
      modelId: "test/codes",
      translate: async (_system, user) => {
        sent.push(user);
        return "@@catalog:0@@\nGuardar";
      },
    };
    const huge = "word ".repeat(9000);
    const options = { glossary: EMPTY_GLOSSARY, sourceLocale: "en-US", targetLocale: "pt-BR", partialResults: true, translator };

    const segments = await translateSegments({ ...options, segments: [{ id: "big", text: huge }], maxPromptTokens: 1000 });
    const catalog = await translateCatalogEntries({
      ...options,
      entries: [
        { key: "save", source: "Save" },
        { key: "big", source: huge },
        { key: "bad", source: "Hello {{name}}" },
      ],
      inputTokenBudget: 100_000,
    });

    expect(segments.outcomes?.get("big")).toMatchObject({ status: "failed", codes: ["SEGMENT_TOO_LARGE"], attempts: 0 });
    expect(
      Object.fromEntries([...(catalog.outcomes ?? [])].map(([key, outcome]) => [key, outcome.status === "failed" ? outcome.codes : "ok"])),
    ).toEqual({
      save: "ok",
      big: ["SEGMENT_TOO_LARGE"],
      bad: ["INCOMPLETE_REPLY"],
    });
    expect(sent.some((prompt) => prompt.includes("word word"))).toBe(false);
  });

  it("moves unresolved work along a fallback chain within one budget", async () => {
    const log: string[] = [];
    const fallback = (modelId: string, reply: (user: string) => string): Translator => ({
      modelId,
      translate: async (_system, user, signal) => {
        signal?.throwIfAborted();
        log.push(modelId);
        return reply(user);
      },
    });
    const unknownModel = createWorkersAIHttpTranslator({
      accountId: "acct",
      apiToken: "token",
      modelId: "@cf/test/unknown",
      maxTokens: 64,
      fetchImpl: async () =>
        new Response(JSON.stringify({ success: false, errors: [{ code: 5007, message: "No such model" }] }), { status: 400 }),
    });
    const catalog = await translateCatalogEntries({
      translator: unknownModel,
      fallbackTranslators: [
        fallback("test/b", (user) => (user.includes("catalog:0") ? "@@catalog:0@@\nGuardar\n\n@@catalog:1@@\nOla" : "@@catalog:1@@\nOla")),
        fallback("test/c", () => "@@catalog:1@@\nOla {{name}}"),
      ],
      glossary: EMPTY_GLOSSARY,
      entries: [
        { key: "save", source: "Save" },
        { key: "greeting", source: "Hello {{name}}" },
      ],
      sourceLocale: "en-US",
      targetLocale: "pt-BR",
      maxRetries: 3,
    });
    expect(log).toEqual(["test/b", "test/b", "test/c"]);
    expect([...(catalog.outcomes?.values() ?? [])].map(({ status, modelId, attempts }) => [status, modelId, attempts])).toEqual([
      ["translated", "test/b", 2],
      ["translated", "test/c", 4],
    ]);
    expect([...(catalog.usage?.keys() ?? [])]).toEqual(["@cf/test/unknown", "test/b", "test/c"]);

    const controller = new AbortController();
    await expect(
      translateSegments({
        translator: fallback("test/a", () => {
          controller.abort(new Error("cancelled"));
          throw new ModelUnavailableError("test/a");
        }),
        fallbackTranslators: [fallback("test/b", () => "@@body:0@@\nOla")],
        segments: [segment],
        glossary: EMPTY_GLOSSARY,
        sourceLocale: "en-US",
        targetLocale: "pt-BR",
        maxRetries: 3,
        signal: controller.signal,
      }),
    ).rejects.toThrow("cancelled");
  });
});

describe("a deadline in workerd", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps finished work and stops waiting for a binding that takes no signal, on both paths", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const calls: string[] = [];
    // Answers the first text of each path at once and the second long after the deadline.
    const translator = createWorkersAIBindingTranslator({
      modelId: "@cf/test/model",
      maxTokens: 64,
      run: (_model, input) => {
        const prompt = JSON.stringify(input);
        const id = /@@(body:\d|catalog:\d)@@\\n(?:One|Two)/.exec(prompt)?.[1] ?? "none";
        calls.push(id);
        return new Promise((resolve) => setTimeout(resolve, id.endsWith("0") ? 10 : 5_000, { response: `@@${id}@@\nOla` }));
      },
    });
    const options = {
      translator,
      glossary: EMPTY_GLOSSARY,
      sourceLocale: "en-US",
      targetLocale: "pt-BR",
      partialResults: true,
      maxRetries: 2,
    };
    const segments = ["One", "Two"].map((text, index): Segment => ({ id: `body:${index}`, text }));
    const both = async (deadline: number) => {
      const results = Promise.all([
        translateSegments({ ...options, deadline, segments, groups: segments.map((one) => [one]), inputTokenBudget: 1 }),
        translateCatalogEntries({
          ...options,
          deadline,
          entries: segments.map(({ id, text }) => ({ key: id, source: text })),
          maxSegmentsPerBatch: 1,
        }),
      ]);
      await vi.advanceTimersByTimeAsync(100);
      return (await results).map(({ outcomes }) =>
        [...(outcomes?.values() ?? [])].map((outcome) => (outcome.status === "failed" ? outcome.codes : outcome.translation)),
      );
    };

    expect(await both(Date.now() + 100)).toEqual([
      ["Ola", ["DEADLINE_EXCEEDED"]],
      ["Ola", ["DEADLINE_EXCEEDED"]],
    ]);
    expect(calls.toSorted()).toEqual(["body:0", "body:1", "catalog:0", "catalog:1"]);
    // The answers that come too late change nothing.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await both(Date.now())).toEqual([
      [["DEADLINE_EXCEEDED"], ["DEADLINE_EXCEEDED"]],
      [["DEADLINE_EXCEEDED"], ["DEADLINE_EXCEEDED"]],
    ]);
    expect(calls).toHaveLength(4);
  });
});

describe("adapters in workerd", () => {
  it("round-trips JSON and applies a translation", () => {
    const source = '{"entry":{"title":"Hello"}}';
    const options = { sourcePath: "content/entry.json", translatableKeys: { "content/**": ["entry.title"] } };
    const parsed = jsonAdapter.parse(source);
    const segments = jsonAdapter.extractSegments(parsed, source, options);

    expect(segments).toEqual([{ id: "entry.title", text: "Hello" }]);
    const output = jsonAdapter.applyTranslations(parsed, source, new Map([["entry.title", "Ola"]]));
    expect(JSON.parse(output)).toEqual({ entry: { title: "Ola" } });
  });

  it("selects every JSON string with `**`, quoted dotted keys and a root string", () => {
    const source = '{"shipping.note":"Today","shipping":{"note":"Free"},"tags":["new",3],"link":"https://example.test/a"}';
    const options = (fields: string[]) => ({ sourcePath: "data/record.json", translatableKeys: { "data/**": fields } });
    const parsed = jsonAdapter.parse(source);

    expect(jsonAdapter.extractSegments(parsed, source, options(["**"])).map(({ id }) => id)).toEqual([
      '["shipping.note"]',
      "shipping.note",
      "tags[0]",
      "link",
    ]);
    const output = jsonAdapter.applyTranslations(parsed, source, new Map([['["shipping.note"]', "Hoje"]]));
    expect(JSON.parse(output)).toEqual({
      "shipping.note": "Hoje",
      shipping: { note: "Free" },
      tags: ["new", 3],
      link: "https://example.test/a",
    });

    const root = jsonAdapter.parse('"Hello"');
    expect(jsonAdapter.extractSegments(root, '"Hello"', options(["**"]))).toEqual([{ id: ".", text: "Hello" }]);
    expect(jsonAdapter.applyTranslations(root, '"Hello"', new Map([[".", "Ola"]]))).toBe('"Ola"');
    expect(() => jsonAdapter.extractSegments(parsed, source, options([]))).toThrow("no fields selected");
  });

  it("round-trips Remark Markdown and applies translations", () => {
    const source = "# Hello\n\nA **bold** paragraph.\n";
    const options = { sourcePath: "content/entry.md", translatableKeys: {} };
    const parsed = markdownAdapter.parse(source, options.sourcePath);
    const segments = markdownAdapter.extractSegments(parsed, source, options);

    expect(markdownAdapter.applyTranslations(parsed, source, new Map())).toBe(source);
    expect(
      markdownAdapter.applyTranslations(
        parsed,
        source,
        new Map([
          ["body:0", "Ola"],
          ["body:1", "Um paragrafo **em negrito**."],
        ]),
      ),
    ).toBe("# Ola\n\nUm paragrafo **em negrito**.\n");
    expect(segments.map(({ id }) => id)).toEqual(["body:0", "body:1"]);
  });

  it("sends Markdown section headings as prompt context", () => {
    const source = "# Install\n\n## Linux > Debian\n\nRun it.\n";
    const options = { sourcePath: "content/entry.md", translatableKeys: {} };
    const segments = markdownAdapter.extractSegments(markdownAdapter.parse(source, options.sourcePath), source, options);
    const { systemPrompt } = buildPrompt({ segments, glossary: EMPTY_GLOSSARY, sourceLocale: "en-US", targetLocale: "pt-BR" });

    expect(segments.at(-1)?.headingPath).toEqual(["Install", "Linux > Debian"]);
    expect(systemPrompt).toContain('\n  {"headings":["Install","Linux > Debian"],"segments":["body:1","body:2"]}\n]');
  });
});

describe("Workers AI providers in workerd", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("invokes a binding callback with the documented input", async () => {
    const run = vi.fn(async () => ({ response: "Ola" }));
    const translator = createWorkersAIBindingTranslator({ modelId: "@cf/test/model", maxTokens: 64, run });

    await expect(translator.translate("system", "user")).resolves.toBe("Ola");
    expect(run).toHaveBeenCalledWith("@cf/test/model", {
      messages: [
        { role: "system", content: "system" },
        { role: "user", content: "user" },
      ],
      max_tokens: 64,
    });
  });

  it("collects a streamed DeepSeek reply split byte by byte, over the binding and HTTP", async () => {
    const modelId = "@cf/deepseek-ai/deepseek-v4.1-flash-1017";
    const sse = [
      'data: {"choices":[{"index":0,"delta":{"content":"@@a@@\\nOl"}}]}\r\n\r\n',
      ": keep-alive\n\n",
      'data: {"choices":[{"index":0,"delta":{"content":"á"},"finish_reason":"stop"}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":4,"completion_tokens":2}}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    const bytes = new TextEncoder().encode(sse);
    const stream = () =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
          controller.close();
        },
      });
    const reported: unknown[] = [];
    const run = vi.fn(async () => stream());
    const binding = createWorkersAIBindingTranslator({ modelId, maxTokens: 64, run });
    await expect(binding.translate("system", "user", undefined, (info) => reported.push(info))).resolves.toBe("@@a@@\nOlá");
    expect(run).toHaveBeenCalledWith(modelId, expect.objectContaining({ stream: true, max_completion_tokens: 64 }));

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(stream(), { headers: { "Content-Type": "text/event-stream" } })),
    );
    const http = createWorkersAIHttpTranslator({ accountId: "account", apiToken: "token", modelId, maxTokens: 64 });
    await expect(http.translate("system", "user", undefined, (info) => reported.push(info))).resolves.toBe("@@a@@\nOlá");
    expect(reported).toEqual([
      { finishReason: "stop", inputTokens: 4, outputTokens: 2 },
      { finishReason: "stop", inputTokens: 4, outputTokens: 2 },
    ]);
  });

  it("uses a fake global fetch for the HTTP transport", async () => {
    const fetchMock = vi.fn(async (..._args: Parameters<typeof fetch>) => Response.json({ success: true, result: { response: "Ola" } }));
    vi.stubGlobal("fetch", fetchMock);
    const translator = createWorkersAIHttpTranslator({
      accountId: "account",
      apiToken: "token",
      modelId: "@cf/test/model",
      maxTokens: 64,
    });

    await expect(translator.translate("system", "user")).resolves.toBe("Ola");
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://api.cloudflare.com/client/v4/accounts/account/ai/run/@cf/test/model");
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ method: "POST" });
  });
});

it("executes the no-compat Worker fixture", async () => {
  const response = await SELF.fetch("https://example.test/");
  expect(await response.json()).toEqual({
    prompt: true,
    catalog: "Ola, Diogo",
    tokens: ["name"],
    title: "Ola",
    translation: "Ola",
    constellation: 401,
    openapi: "3.1.0",
  });
});

describe("constellation in workerd", () => {
  const post = (app: Constellation, path: string, body: unknown) =>
    app.fetch(
      new Request(`https://example.test${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );

  it("resolves model settings, refusing a temperature for a model Core says rejects it", () => {
    const catalog = modelCatalog({ available: [{ id: "@cf/openai/gpt-oss-120b" }, { id: "claude-opus-4-7" }] });
    const workspace = {
      projects: {
        blog: {
          id: "blog",
          name: "Blog",
          locales: ["de-DE"],
          sourceLocale: "en-US",
          useShared: { rules: true, dnt: true, terms: true },
          sources: [{ id: "default", name: "Default" }],
        },
      },
      rules: [],
      dnt: [],
      terms: [],
      readmes: [],
      markers: [],
      inflections: [],
    };
    const settings = [{ scope: { project: "shared", source: "all", locale: "global" }, settings: { temperature: 0.2 }, revision: 1 }];
    const view = { catalog, settings, workspace, project: "blog", source: "default", locale: "de-DE" };
    expect(resolveModelSettings(view)).toEqual({ chain: ["@cf/openai/gpt-oss-120b"], temperature: 0.2 });
    expect(() => resolveModelSettings({ ...view, request: { model: "claude-opus-4-7" } })).toThrow("doesn't accept a temperature");
  });

  it("computes matching examples with Core's matcher", () => {
    expect(matchExamples("Worker", { ignoreCase: true, inflections: true })).toEqual({
      ignoreCase: { text: "worker", matches: true },
      inflections: { text: "Workers", matches: true },
    });
    expect(matchExamples("Worker", {}).inflections?.matches).toBe(false);
  });

  it("publishes on D1 and serves the bundle from R2", async () => {
    const app = readingEverything(previewing(createConstellation))({
      db: d1(env.DB),
      snapshots: r2(env.SNAPSHOTS),
      identity: async () => ({ email: "admin@example.com" }),
      admins: ["admin@example.com"],
    });
    const items = [
      {
        after: {
          kind: "project",
          value: {
            id: "blog",
            name: "Blog",
            locales: ["de-DE"],
            sourceLocale: "en-US",
            useShared: { rules: true, dnt: true, terms: true },
            sources: [{ id: "default", name: "Default", format: "json", fields: ["products.*.name"] }],
          },
        },
      },
      {
        after: {
          kind: "dnt",
          value: {
            id: "d1",
            scope: { project: "shared", source: "all", locale: "global" },
            term: "Workers",
            ignoreCase: true,
            action: "add",
          },
        },
      },
      {
        after: {
          kind: "term",
          value: {
            id: "t1",
            scope: { project: "shared", source: "all", locale: "de-DE" },
            source: "data center",
            translation: "Rechenzentrum",
            otherTranslations: ["Datencenter"],
            inflections: true,
          },
        },
      },
      {
        after: {
          kind: "inflection",
          value: { language: "de", scope: { project: "shared", source: "all", locale: "global" }, suffixes: [["", "s"]] },
        },
      },
    ];
    const drafted = (await (await post(app, "/api/drafts", { items: items.map((i) => ({ ...i, base: null })) })).json()) as {
      drafts: unknown[];
    };
    expect((await post(app, "/api/publish", { drafts: drafted.drafts, note: "" })).status).toBe(200);
    const grants = [{ project: "blog", source: "default", locale: "*", permissions: ["glossary:read"] }];
    const created = await post(app, "/api/service-accounts", { name: "Blog read token", grants, key: { name: "Build" } });
    const token = ((await created.json()) as { key: { secret: string } }).key.secret;

    const bundle = await app.fetch(
      new Request("https://example.test/api/v1/glossaries/blog/default", { headers: { authorization: `Bearer ${token}` } }),
    );
    const sent = await bundle.json();
    expect(sent).toEqual({
      project: "blog",
      source: "default",
      release: 1,
      inflectionRules: { de: { suffixes: [["", "s"]] } },
      locales: {
        "de-DE": {
          version: "1",
          doNotTranslate: [{ term: "Workers", ignoreCase: true }],
          preferredTranslations: { "data center": { translation: ["Rechenzentrum", "Datencenter"], inflections: true } },
          styleRules: [],
        },
      },
    });
    const parsed = parseGlossaryBundle(sent, "bundle");
    expect(parsed.inflectionRules).toEqual({ de: { suffixes: [["", "s"]] } });
    expect(parsed.locales["de-DE"]?.preferredTranslations["data center"]).toEqual({
      translation: ["Rechenzentrum", "Datencenter"],
      inflections: true,
    });
    const state = (await (await app.fetch(new Request("https://example.test/api/everything"))).json()) as { events: { title: string }[] };
    expect(state.events.map((e) => e.title)).toEqual([
      "Blog read token (service account) fetched Blog release 1",
      "admin@example.com added the key “Build” to Blog read token (service account)",
      "admin@example.com created Blog read token (service account)",
      "admin@example.com published Blog 1",
    ]);
  });
});
