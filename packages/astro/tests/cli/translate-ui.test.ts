import { describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";

import { parseTranslateUiArgs, runTranslateUi } from "../../src/cli/translate-ui.js";

/**
 * Tests for the `polystella translate-ui` subcommand argv parser
 * + light wiring tests for the `--sync-only` mode (the only mode
 * that doesn't require a real or mocked provider). The AI pipeline
 * itself is covered by core's `tests/catalog-translate.test.ts`.
 *
 * Mocking the provider end-to-end through the CLI requires a real
 * `polystella.config.mjs` plus dynamic import of the configured
 * provider stack, which is out of scope here — that integration
 * surface is exercised by the smoke tests against fixtures.
 */

async function tmpProjectWithAstroConfig(opts: {
  defaultLocale: string;
  locales: string[];
  polystellaConfig?: string;
  files?: Record<string, string>;
}): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "polystella-translate-ui-"));
  await mkdir(path.join(dir, "src", "content", "i18n"), { recursive: true });
  await writeFile(
    path.join(dir, "astro.config.mjs"),
    `export default {
  i18n: {
    defaultLocale: ${JSON.stringify(opts.defaultLocale)},
    locales: ${JSON.stringify(opts.locales)},
  },
};
`,
    "utf8",
  );
  if (opts.polystellaConfig !== undefined) {
    await writeFile(path.join(dir, "polystella.config.mjs"), opts.polystellaConfig, "utf8");
  }
  for (const [rel, contents] of Object.entries(opts.files ?? {})) {
    const abs = path.resolve(dir, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, contents, "utf8");
  }
  return dir;
}

function workersAiResponseFromPrompt(userPrompt: string): string {
  const ids: string[] = [];
  for (const match of userPrompt.matchAll(/^@@([^@\n]+?)@@$/gm)) {
    const id = match[1];
    if (id !== undefined) ids.push(id);
  }
  return ids.map((id) => `@@${id}@@\ntranslated ${id}`).join("\n\n");
}

function workersAiUserPrompt(init: RequestInit | undefined): string {
  const rawBody = init?.body;
  if (typeof rawBody !== "string") {
    throw new Error("expected Workers AI request body to be a string");
  }
  const parsed = JSON.parse(rawBody) as {
    messages?: Array<{ role?: unknown; content?: unknown }>;
  };
  const userMessage = parsed.messages?.find((message) => message.role === "user");
  if (typeof userMessage?.content !== "string") {
    throw new Error("expected Workers AI user message");
  }
  return userMessage.content;
}

async function wait(ms: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

describe("parseTranslateUiArgs", () => {
  it("parses an empty argv to defaults", () => {
    expect(parseTranslateUiArgs([])).toEqual({ syncOnly: false, help: false });
  });

  it("parses --sync-only", () => {
    expect(parseTranslateUiArgs(["--sync-only"])).toEqual({ syncOnly: true, help: false });
  });

  it("parses --locale <code>", () => {
    expect(parseTranslateUiArgs(["--locale", "pt-BR"])).toEqual({
      syncOnly: false,
      help: false,
      locale: "pt-BR",
    });
  });

  it("parses --base <dir>", () => {
    expect(parseTranslateUiArgs(["--base", "./locales"])).toEqual({
      syncOnly: false,
      help: false,
      base: "./locales",
    });
  });

  it("throws on unknown flag", () => {
    expect(() => parseTranslateUiArgs(["--bogus"])).toThrowError(/Unknown flag/);
  });

  it("throws when --locale is missing a value", () => {
    expect(() => parseTranslateUiArgs(["--locale"])).toThrowError(/--locale requires a value/);
  });
});

describe("runTranslateUi", () => {
  it("prints help and exits 0 when --help is set", async () => {
    const log = vi.fn();
    const code = await runTranslateUi({ syncOnly: false, help: true }, { cwd: "/dev/null", log, warn: vi.fn(), err: vi.fn() });
    expect(code).toBe(0);
    expect(log.mock.calls[0]?.[0]).toMatch(/polystella translate-ui/);
  });

  it("returns 1 when astro.config.mjs is missing", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "polystella-translate-ui-noconfig-"));
    const err = vi.fn();
    const code = await runTranslateUi({ syncOnly: false, help: false }, { cwd: dir, log: vi.fn(), warn: vi.fn(), err });
    expect(code).toBe(1);
    expect(err.mock.calls.some((c) => c[0].includes("astro.config.mjs"))).toBe(true);
  });

  it("returns 1 when --locale isn't declared in i18n.locales", async () => {
    const cwd = await tmpProjectWithAstroConfig({
      defaultLocale: "en-US",
      locales: ["en-US", "pt-BR"],
    });
    const err = vi.fn();
    const code = await runTranslateUi({ syncOnly: false, help: false, locale: "zh-CN" }, { cwd, log: vi.fn(), warn: vi.fn(), err });
    expect(code).toBe(1);
    expect(err.mock.calls.some((c) => c[0].includes("not declared"))).toBe(true);
  });

  it("--sync-only succeeds without a polystella.config.mjs (no provider needed)", async () => {
    const cwd = await tmpProjectWithAstroConfig({
      defaultLocale: "en-US",
      locales: ["en-US", "pt-BR"],
      files: {
        "src/content/i18n/en-US.json": `{ "a": "A", "b": "B" }`,
      },
    });
    const log = vi.fn();
    const code = await runTranslateUi({ syncOnly: true, help: false }, { cwd, log, warn: vi.fn(), err: vi.fn() });
    expect(code).toBe(0);
    const ptText = await readFile(path.resolve(cwd, "src/content/i18n/pt-BR.json"), "utf8");
    expect(ptText).toBe('{\n  "a": "",\n  "b": ""\n}\n');
  });

  it("returns 1 when no provider is configured", async () => {
    // Minimal polystella.config.mjs without a provider — the AI step
    // can't run, so the CLI must refuse rather than silently do nothing.
    const cwd = await tmpProjectWithAstroConfig({
      defaultLocale: "en-US",
      locales: ["en-US", "pt-BR"],
      polystellaConfig: `export default {};\n`,
      files: {
        "src/content/i18n/en-US.json": `{ "a": "A" }`,
      },
    });
    const err = vi.fn();
    const code = await runTranslateUi({ syncOnly: false, help: false }, { cwd, log: vi.fn(), warn: vi.fn(), err });
    expect(code).toBe(1);
    expect(err.mock.calls.some((c) => c[0].includes("no provider configured"))).toBe(true);
  });

  it("skips complete locale files before requiring a provider", async () => {
    const cwd = await tmpProjectWithAstroConfig({
      defaultLocale: "en-US",
      locales: ["en-US", "pt-BR"],
      polystellaConfig: `export default {};\n`,
      files: {
        "src/content/i18n/en-US.json": `{ "a": "A" }`,
        "src/content/i18n/pt-BR.json": `{ "a": "Já traduzido" }`,
      },
    });
    const log = vi.fn();
    const err = vi.fn();
    const code = await runTranslateUi({ syncOnly: false, help: false }, { cwd, log, warn: vi.fn(), err });
    const lines = log.mock.calls.map((call) => String(call[0]));

    expect(code).toBe(0);
    expect(err).not.toHaveBeenCalled();
    expect(lines.some((line) => line.includes("[1/1] pt-BR — skipped, no empty placeholders"))).toBe(true);
    expect(lines.some((line) => line.includes("starting locale pt-BR"))).toBe(false);
  });

  it("pre-scans locales, logs progress, and caps translation concurrency at 3", async () => {
    const targetLocales = ["de-DE", "es-ES", "fr-FR", "it-IT", "pt-BR"];
    const files: Record<string, string> = {
      "src/content/i18n/en-US.json": `{ "a": "A", "b": "B" }`,
    };
    for (const locale of targetLocales) {
      files[`src/content/i18n/${locale}.json`] = `{ "a": "", "b": "" }`;
    }

    const cwd = await tmpProjectWithAstroConfig({
      defaultLocale: "en-US",
      locales: ["en-US", ...targetLocales],
      polystellaConfig: `export default {
  concurrency: 9,
  maxRetries: 0,
  provider: {
    kind: "workers-ai",
    accountId: "fake-account",
    apiToken: "fake-token",
    endpoint: "https://example.test/workers-ai",
    model: "fake/model",
  },
};
`,
      files,
    });

    const originalFetch = globalThis.fetch;
    let active = 0;
    let maxActive = 0;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      active++;
      maxActive = Math.max(maxActive, active);
      try {
        const userPrompt = workersAiUserPrompt(init);
        await wait(10);
        return new Response(JSON.stringify({ result: { response: workersAiResponseFromPrompt(userPrompt) }, success: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      } finally {
        active--;
      }
    }) as typeof fetch;

    try {
      const log = vi.fn();
      const err = vi.fn();
      const code = await runTranslateUi({ syncOnly: false, help: false }, { cwd, log, warn: vi.fn(), err });
      const lines = log.mock.calls.map((call) => String(call[0]));
      const firstStarting = lines.findIndex((line) => line.includes("starting locale"));
      const lastQueued = lines.reduce((last, line, index) => (line.includes("queued") ? index : last), -1);

      expect(code).toBe(0);
      expect(err).not.toHaveBeenCalled();
      expect(maxActive).toBe(3);
      expect(lines.some((line) => line.includes("translating 5 locale(s) out of 5 checked (concurrency 3, max 3)"))).toBe(true);
      expect(firstStarting).toBeGreaterThan(lastQueued);
      expect(lines.some((line) => line.includes("[1/5] de-DE — queued 2 empty placeholder(s)"))).toBe(true);
      expect(lines.some((line) => line.includes("[1/5] to translate, [1/5] total — starting locale de-DE"))).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("sends glossary bundle warnings to err and the load line to log", async () => {
    const cwd = await tmpProjectWithAstroConfig({
      defaultLocale: "en-US",
      locales: ["en-US", "de-DE", "es-ES"],
      polystellaConfig: `export default {
  maxRetries: 0,
  glossary: { bundle: { url: "https://glossary.example.com/blog.json?token=do-not-log" } },
  provider: { kind: "workers-ai", accountId: "a", apiToken: "t", endpoint: "https://example.test/workers-ai", model: "fake/model" },
};
`,
      files: {
        "src/content/i18n/en-US.json": `{ "a": "A" }`,
        "src/content/i18n/de-DE.json": `{ "a": "" }`,
      },
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).startsWith("https://glossary.example.com/"))
        return Response.json({ site: "blog", locales: { "de-DE": { version: "1" } } });
      return new Response(JSON.stringify({ result: { response: workersAiResponseFromPrompt(workersAiUserPrompt(init)) }, success: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;
    try {
      const log = vi.fn();
      const err = vi.fn();
      await runTranslateUi({ syncOnly: false, help: false }, { cwd, log, warn: vi.fn(), err });
      const errLines = err.mock.calls.map((call) => String(call[0]));
      expect(errLines.some((line) => line.startsWith("[polystella] ") && line.includes("es-ES"))).toBe(true);
      expect(
        log.mock.calls.some((call) => String(call[0]).includes("glossary bundle blog from https://glossary.example.com/blog.json")),
      ).toBe(true);
      expect([...errLines, ...log.mock.calls.map((call) => String(call[0]))].join("\n")).not.toContain("do-not-log");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("translates nested catalogs and writes them back nested, preserving group titles", async () => {
    const cwd = await tmpProjectWithAstroConfig({
      defaultLocale: "en-US",
      locales: ["en-US", "pt-BR"],
      polystellaConfig: `export default {
  maxRetries: 0,
  provider: {
    kind: "workers-ai",
    accountId: "fake-account",
    apiToken: "fake-token",
    endpoint: "https://example.test/workers-ai",
    model: "fake/model",
  },
};
`,
      files: {
        "src/content/i18n/en-US.json": `{
  "site": {
    "i18n_group_title": "Site",
    "title": "Cloudflare Blog"
  }
}
`,
        "src/content/i18n/pt-BR.json": `{
  "site": {
    "i18n_group_title": "Sítio",
    "title": ""
  }
}
`,
      },
    });

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      const userPrompt = workersAiUserPrompt(init);
      await wait(10);
      return new Response(JSON.stringify({ result: { response: workersAiResponseFromPrompt(userPrompt) }, success: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    try {
      const code = await runTranslateUi({ syncOnly: false, help: false }, { cwd, log: vi.fn(), warn: vi.fn(), err: vi.fn() });
      expect(code).toBe(0);
      const ptText = await readFile(path.resolve(cwd, "src/content/i18n/pt-BR.json"), "utf8");
      expect(ptText).toBe('{\n  "site": {\n    "i18n_group_title": "Sítio",\n    "title": "translated catalog:0"\n  }\n}\n');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('translates {name} messages with catalog.messageSyntax "icu" and never sends invalid ICU sources', async () => {
    const cwd = await tmpProjectWithAstroConfig({
      defaultLocale: "en",
      locales: ["en", "de"],
      polystellaConfig: `export default {
  maxRetries: 0,
  catalog: { messageSyntax: "icu" },
  provider: { kind: "workers-ai", accountId: "a", apiToken: "t", endpoint: "https://example.test/workers-ai", model: "fake/model" },
};
`,
      files: {
        "src/content/i18n/en.json": `{\n  "hi": "Hello {name}",\n  "bold": "{#b}Hi{/b}"\n}\n`,
        "src/content/i18n/de.json": `{\n  "hi": "",\n  "bold": ""\n}\n`,
      },
    });

    const bodies: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      bodies.push(String(init?.body));
      const ids = [...workersAiUserPrompt(init).matchAll(/^@@([^@\n]+?)@@$/gm)].map((match) => match[1]);
      const response = ids.map((id) => `@@${id}@@\nHallo {name}`).join("\n\n");
      return new Response(JSON.stringify({ result: { response }, success: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    try {
      const warn = vi.fn();
      const code = await runTranslateUi({ syncOnly: false, help: false }, { cwd, log: vi.fn(), warn, err: vi.fn() });
      expect(code).toBe(2);
      expect(bodies).toHaveLength(1);
      expect(bodies[0]).toContain("Preserve every `{token}` placeholder");
      expect(bodies[0]).not.toContain("{#b}");
      expect(warn.mock.calls.map((call) => String(call[0])).join("\n")).toContain("bold: the source is not a valid ICU message");
      expect(await readFile(path.resolve(cwd, "src/content/i18n/de.json"), "utf8")).toBe('{\n  "hi": "Hallo {name}",\n  "bold": ""\n}\n');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("fills keys whose translation misses a warnOnly glossary entry, and prints the glossary warnings", async () => {
    const cwd = await tmpProjectWithAstroConfig({
      defaultLocale: "en",
      locales: ["en", "de"],
      polystellaConfig: `export default {
  maxRetries: 0,
  glossary: { inline: { de: { preferredTranslations: { edge: { translation: "Rand", warnOnly: true } } } } },
  provider: { kind: "workers-ai", accountId: "a", apiToken: "t", endpoint: "https://example.test/workers-ai", model: "fake/model" },
};
`,
      files: {
        "src/content/i18n/en.json": `{\n  "title": "the edge"\n}\n`,
        "src/content/i18n/de.json": `{\n  "title": ""\n}\n`,
      },
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ result: { response: "@@catalog:0@@\ndie Kante" }, success: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;
    try {
      const warn = vi.fn();
      const code = await runTranslateUi({ syncOnly: false, help: false }, { cwd, log: vi.fn(), warn, err: vi.fn() });
      expect(code).toBe(0);
      const warnings = warn.mock.calls.map((call) => String(call[0])).join("\n");
      expect(warnings).toContain("de: 1 key(s) filled with glossary warnings:");
      expect(warnings).toContain('- title: "edge" must be translated as "Rand"');
      expect(await readFile(path.resolve(cwd, "src/content/i18n/de.json"), "utf8")).toBe('{\n  "title": "die Kante"\n}\n');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("never sends catalog.ignoreKeys entries to the model and keeps them in the written file", async () => {
    const schema = "https://inlang.com/schema/inlang-message-format";
    const cwd = await tmpProjectWithAstroConfig({
      defaultLocale: "en",
      locales: ["en", "de"],
      polystellaConfig: `export default {
  maxRetries: 0,
  catalog: { ignoreKeys: ["\\\\$schema", "plural"] },
  provider: { kind: "workers-ai", accountId: "a", apiToken: "t", endpoint: "https://example.test/workers-ai", model: "fake/model" },
};
`,
      files: {
        "src/content/i18n/en.json": `{\n  "$schema": "${schema}",\n  "greeting": "Hello",\n  "plural": [{ "match": {} }]\n}\n`,
        "src/content/i18n/de.json": `{\n  "greeting": "",\n  "plural": ["kept"]\n}\n`,
      },
    });

    const prompts: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      const userPrompt = workersAiUserPrompt(init);
      prompts.push(userPrompt);
      return new Response(JSON.stringify({ result: { response: workersAiResponseFromPrompt(userPrompt) }, success: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    try {
      const code = await runTranslateUi({ syncOnly: false, help: false }, { cwd, log: vi.fn(), warn: vi.fn(), err: vi.fn() });
      expect(code).toBe(0);
      expect(prompts.join("\n")).not.toContain(schema);
      expect(prompts.join("\n")).not.toContain("kept");
      const deText = await readFile(path.resolve(cwd, "src/content/i18n/de.json"), "utf8");
      expect(deText).toBe(`{\n  "$schema": "${schema}",\n  "greeting": "translated catalog:0",\n  "plural": [\n    "kept"\n  ]\n}\n`);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  describe("usage line", () => {
    const usage = { prompt_tokens: 1_000_000, completion_tokens: 500_000 };

    async function runWithUsage(pricesConfig: string, replyUsage: unknown) {
      const cwd = await tmpProjectWithAstroConfig({
        defaultLocale: "en",
        locales: ["en", "de"],
        polystellaConfig: `export default {
  maxRetries: 0,
  provider: {
    kind: "workers-ai",
    accountId: "a",
    apiToken: "t",
    endpoint: "https://example.test/workers-ai",
    model: "fake/model",
    ${pricesConfig}
  },
};
`,
        files: { "src/content/i18n/en.json": `{\n  "hi": "Hello"\n}\n`, "src/content/i18n/de.json": `{\n  "hi": ""\n}\n` },
      });
      const originalFetch = globalThis.fetch;
      globalThis.fetch = (async (_url: string, init?: RequestInit) =>
        new Response(
          JSON.stringify({
            success: true,
            result: {
              choices: [{ message: { content: workersAiResponseFromPrompt(workersAiUserPrompt(init)) } }],
              ...(replyUsage === undefined ? {} : { usage: replyUsage }),
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )) as typeof fetch;
      try {
        const log = vi.fn();
        const warn = vi.fn();
        const err = vi.fn();
        const code = await runTranslateUi({ syncOnly: false, help: false }, { cwd, log, warn, err });
        const lines = log.mock.calls.map((call) => String(call[0]));
        return { code, usageLines: lines.filter((line) => line.includes("translate-ui: usage")), err };
      } finally {
        globalThis.fetch = originalFetch;
      }
    }

    it("logs the cost at list price when provider.prices has the model", async () => {
      const { code, usageLines } = await runWithUsage(`prices: { "fake/model": { inputPerMillion: 1, outputPerMillion: 4 } },`, usage);
      expect(code).toBe(0);
      expect(usageLines).toEqual([
        "[polystella] translate-ui: usage — 1 model call, 1,000,000 input / 500,000 output tokens, estimated cost $3.0000 (tokens × list price).",
      ]);
    });

    it("logs tokens and the unpriced model when no price is known", async () => {
      const { usageLines } = await runWithUsage("", usage);
      expect(usageLines).toEqual([
        "[polystella] translate-ui: usage — 1 model call, 1,000,000 input / 500,000 output tokens, no price for fake/model (left out of the estimate).",
      ]);
    });

    it("says how many calls reported no token counts", async () => {
      const { usageLines } = await runWithUsage(`prices: { "fake/model": { inputPerMillion: 1, outputPerMillion: 4 } },`, undefined);
      expect(usageLines).toEqual(["[polystella] translate-ui: usage — 1 model call, 0 input / 0 output tokens, 1 without token counts."]);
    });

    it("rejects an invalid provider.prices before translating", async () => {
      const { code, usageLines, err } = await runWithUsage(
        `prices: { "fake/model": { inputPerMillion: -1, outputPerMillion: 4 } },`,
        usage,
      );
      expect(code).toBe(1);
      expect(usageLines).toEqual([]);
      expect(String(err.mock.calls[0]?.[0])).toContain("provider.prices.fake/model");
    });
  });
});
