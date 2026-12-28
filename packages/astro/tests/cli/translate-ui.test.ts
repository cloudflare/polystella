import { describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";

import { runCheckUi } from "../../src/cli/check-ui.js";
import { runSyncUi } from "../../src/cli/sync-ui.js";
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

  it("recognises an inflected rendering with a glossary bundle's target-language rules", async () => {
    const run = async (inflectionRules: object) => {
      const cwd = await tmpProjectWithAstroConfig({
        defaultLocale: "en-US",
        locales: ["en-US", "de-DE"],
        polystellaConfig: `export default {
  maxRetries: 0,
  glossary: { bundle: { url: "https://glossary.example.com/blog.json" } },
  provider: { kind: "workers-ai", accountId: "a", apiToken: "t", endpoint: "https://example.test/workers-ai", model: "fake/model" },
};
`,
        files: { "src/content/i18n/en-US.json": `{ "a": "The child" }`, "src/content/i18n/de-DE.json": `{ "a": "" }` },
      });
      const originalFetch = globalThis.fetch;
      globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).startsWith("https://glossary.example.com/"))
          return Response.json({
            locales: { "de-DE": { preferredTranslations: { child: { translation: "Kind", inflections: true } } } },
            inflectionRules,
          });
        const reply = workersAiResponseFromPrompt(workersAiUserPrompt(init)).replace(/translated \S+/g, "Die Kinder");
        return Response.json({ result: { response: reply }, success: true });
      }) as typeof fetch;
      try {
        const lines: string[] = [];
        const record = (message: string) => lines.push(message);
        await runTranslateUi({ syncOnly: false, help: false }, { cwd, log: vi.fn(), warn: record, err: record });
        expect(JSON.parse(await readFile(path.join(cwd, "src/content/i18n/de-DE.json"), "utf8"))).toEqual({ a: "Die Kinder" });
        return lines.filter((line) => line.includes("Kind"));
      } finally {
        globalThis.fetch = originalFetch;
      }
    };
    expect(await run({ de: { words: [["kind", "kinder"]] } })).toEqual([]);
    expect(await run({})).not.toEqual([]);
  });

  it("matches terms with a glossary bundle's inflection rules, and lets polystella.config.mjs replace a list with a warning", async () => {
    const run = async (hostRules: string) => {
      const cwd = await tmpProjectWithAstroConfig({
        defaultLocale: "en-US",
        locales: ["en-US", "de-DE"],
        polystellaConfig: `export default {
  maxRetries: 0,
  glossary: { bundle: { url: "https://glossary.example.com/blog.json" }${hostRules} },
  provider: { kind: "workers-ai", accountId: "a", apiToken: "t", endpoint: "https://example.test/workers-ai", model: "fake/model" },
};
`,
        files: { "src/content/i18n/en-US.json": `{ "a": "Children" }`, "src/content/i18n/de-DE.json": `{ "a": "" }` },
      });
      const bodies: string[] = [];
      const originalFetch = globalThis.fetch;
      globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).startsWith("https://glossary.example.com/"))
          return Response.json({
            locales: { "de-DE": { preferredTranslations: { child: { translation: "Kind", ignoreCase: true, inflections: true } } } },
            inflectionRules: { en: { words: [["child", "children"]] } },
          });
        bodies.push(String(init?.body));
        return new Response(
          JSON.stringify({ result: { response: workersAiResponseFromPrompt(workersAiUserPrompt(init)) }, success: true }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }) as typeof fetch;
      try {
        const err = vi.fn();
        await runTranslateUi({ syncOnly: false, help: false }, { cwd, log: vi.fn(), warn: vi.fn(), err });
        return {
          sent: bodies.join("\n"),
          errors: err.mock.calls.map((call) => String(call[0])).filter((line) => line.includes("inflectionRules")),
        };
      } finally {
        globalThis.fetch = originalFetch;
      }
    };
    expect(await run("")).toEqual({ sent: expect.stringContaining("Kind"), errors: [] });
    const replaced = await run(`, inflectionRules: { en: { words: [["mouse", "mice"]] } }`);
    expect(replaced.sent).not.toContain("Kind");
    expect(replaced.errors).toEqual([`[polystella] glossary.inflectionRules replaces the glossary bundle's words for "en"`]);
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

  it("writes the keys that passed and exits 2 when another key's reply loses a placeholder", async () => {
    const cwd = await tmpProjectWithAstroConfig({
      defaultLocale: "en",
      locales: ["en", "de"],
      polystellaConfig: `export default {
  maxRetries: 0,
  provider: { kind: "workers-ai", accountId: "a", apiToken: "t", endpoint: "https://example.test/workers-ai", model: "fake/model" },
};
`,
      files: {
        "src/content/i18n/en.json": `{\n  "save": "Save",\n  "greeting": "Hello {{name}}"\n}\n`,
        "src/content/i18n/de.json": `{\n  "save": "",\n  "greeting": ""\n}\n`,
      },
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ result: { response: "@@catalog:0@@\nSpeichern\n\n@@catalog:1@@\nHallo" }, success: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;
    try {
      const warn = vi.fn();
      const code = await runTranslateUi({ syncOnly: false, help: false }, { cwd, log: vi.fn(), warn, err: vi.fn() });
      expect(code).toBe(2);
      expect(warn.mock.calls.map((call) => String(call[0])).join("\n")).toContain("greeting: missing {{name}}");
      expect(await readFile(path.resolve(cwd, "src/content/i18n/de.json"), "utf8")).toBe(
        '{\n  "save": "Speichern",\n  "greeting": ""\n}\n',
      );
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

describe("translate-ui context files", () => {
  const CATALOG = "src/content/i18n";
  const SENTINEL = "CTX_SENTINEL_9d2c";

  function config(catalog = ""): string {
    return `export default {
  maxRetries: 0,
  ${catalog}
  provider: { kind: "workers-ai", accountId: "a", apiToken: "t", endpoint: "https://example.test/workers-ai", model: "fake/model" },
};
`;
  }

  async function translate(cwd: string, flags: { base?: string; locale?: string } = {}) {
    const bodies: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      bodies.push(String(init?.body));
      return new Response(JSON.stringify({ result: { response: workersAiResponseFromPrompt(workersAiUserPrompt(init)) }, success: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;
    try {
      const [log, warn, err] = [vi.fn(), vi.fn(), vi.fn()];
      const code = await runTranslateUi({ syncOnly: false, help: false, ...flags }, { cwd, log, warn, err });
      const text = (fn: typeof log) => fn.mock.calls.map((call) => String(call[0])).join("\n");
      return { code, requests: bodies.join("\n"), log: text(log), warn: text(warn), err: text(err) };
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  const read = (cwd: string, file: string) => readFile(path.resolve(cwd, file), "utf8");

  it("sends hints from <defaultLocale>.context.json and never writes them to a catalog", async () => {
    const context = `{ "nav": { "home": "${SENTINEL}: link to the start page" } }\n`;
    const cwd = await tmpProjectWithAstroConfig({
      defaultLocale: "en",
      locales: ["en", "de"],
      polystellaConfig: config(),
      files: {
        [`${CATALOG}/en.json`]: `{\n  "nav": {\n    "home": "Home"\n  }\n}\n`,
        [`${CATALOG}/de.json`]: `{\n  "nav": {\n    "home": ""\n  }\n}\n`,
        [`${CATALOG}/en.context.json`]: context,
      },
    });
    const result = await translate(cwd);
    expect(result.code).toBe(0);
    expect(result.log).toContain(`using 1 hint(s) from ${CATALOG}/en.context.json`);
    expect(result.requests).toContain("SEGMENT CONTEXT");
    expect(result.requests).toContain(SENTINEL);
    expect(await read(cwd, `${CATALOG}/de.json`)).toBe('{\n  "nav": {\n    "home": "translated catalog:0"\n  }\n}\n');
    expect(await read(cwd, `${CATALOG}/en.json`)).not.toContain(SENTINEL);
    expect(await read(cwd, `${CATALOG}/en.context.json`)).toBe(context);
  });

  it("reads only catalog.contextFile when set and never merges the automatic file", async () => {
    const cwd = await tmpProjectWithAstroConfig({
      defaultLocale: "en",
      locales: ["en", "de"],
      polystellaConfig: config(`catalog: { contextFile: "hints/ui.json" },`),
      files: {
        [`${CATALOG}/en.json`]: `{ "home": "Home", "save": "Save" }\n`,
        [`${CATALOG}/de.json`]: `{ "home": "", "save": "" }\n`,
        [`${CATALOG}/en.context.json`]: `{ "save": "HINT_FROM_AUTOMATIC_FILE" }\n`,
        "hints/ui.json": `{ "home": "HINT_FROM_CONFIGURED_FILE" }\n`,
      },
    });
    const result = await translate(cwd);
    expect(result.code).toBe(0);
    expect(result.log).toContain("using 1 hint(s) from hints/ui.json");
    expect(result.requests).toContain("HINT_FROM_CONFIGURED_FILE");
    expect(result.requests).not.toContain("HINT_FROM_AUTOMATIC_FILE");
  });

  it("fails before the sync step and any model call when catalog.contextFile does not exist", async () => {
    const cwd = await tmpProjectWithAstroConfig({
      defaultLocale: "en",
      locales: ["en", "de"],
      polystellaConfig: config(`catalog: { contextFile: "hints/missing.json" },`),
      files: { [`${CATALOG}/en.json`]: `{ "home": "Home", "save": "Save" }\n`, [`${CATALOG}/de.json`]: `{ "home": "" }\n` },
    });
    const result = await translate(cwd);
    expect(result.code).toBe(1);
    expect(result.err).toContain("catalog.contextFile hints/missing.json does not exist");
    expect(result.requests).toBe("");
    expect(await read(cwd, `${CATALOG}/de.json`)).toBe(`{ "home": "" }\n`);
  });

  it("rejects a malformed context file with its path and key before any model call", async () => {
    const cwd = await tmpProjectWithAstroConfig({
      defaultLocale: "en",
      locales: ["en", "de"],
      polystellaConfig: config(),
      files: {
        [`${CATALOG}/en.json`]: `{ "nav": { "home": "Home" } }\n`,
        [`${CATALOG}/de.json`]: `{ "nav": { "home": "" } }\n`,
        [`${CATALOG}/en.context.json`]: `{ "nav": { "home": 3 } }\n`,
      },
    });
    const result = await translate(cwd);
    expect(result.code).toBe(1);
    expect(result.err).toContain(`context file ${CATALOG}/en.context.json: catalog value at "nav.home" must be a string`);
    expect(result.requests).toBe("");
  });

  it("warns about hints whose key has no source message", async () => {
    const cwd = await tmpProjectWithAstroConfig({
      defaultLocale: "en",
      locales: ["en", "de"],
      polystellaConfig: config(),
      files: {
        [`${CATALOG}/en.json`]: `{ "nav": { "home": "Home" } }\n`,
        [`${CATALOG}/de.json`]: `{ "nav": { "home": "" } }\n`,
        [`${CATALOG}/en.context.json`]: `{ "nav": { "home": "Start page", "contact": "Removed link" }, "footer.note": "Gone" }\n`,
      },
    });
    const result = await translate(cwd);
    expect(result.code).toBe(0);
    expect(result.warn).toContain(`${CATALOG}/en.context.json has hints for keys not in en.json: footer.note, nav.contact`);
  });

  it("keeps filled values when a hint changes; an emptied value is translated again with the new hint", async () => {
    const cwd = await tmpProjectWithAstroConfig({
      defaultLocale: "en",
      locales: ["en", "de"],
      polystellaConfig: config(),
      files: {
        [`${CATALOG}/en.json`]: `{\n  "post": "Post",\n  "save": "Save"\n}\n`,
        [`${CATALOG}/de.json`]: `{\n  "post": "Pfosten",\n  "save": ""\n}\n`,
        [`${CATALOG}/en.context.json`]: `{ "post": "NEW_HINT_POST: verb, publish", "save": "NEW_HINT_SAVE: button" }\n`,
      },
    });
    const first = await translate(cwd);
    expect(first.code).toBe(0);
    expect(first.requests).toContain("NEW_HINT_SAVE");
    expect(first.requests).not.toContain("NEW_HINT_POST");
    expect(await read(cwd, `${CATALOG}/de.json`)).toBe('{\n  "post": "Pfosten",\n  "save": "translated catalog:0"\n}\n');

    await writeFile(path.resolve(cwd, `${CATALOG}/de.json`), '{\n  "post": "",\n  "save": "translated catalog:0"\n}\n', "utf8");
    const second = await translate(cwd);
    expect(second.code).toBe(0);
    expect(second.requests).toContain("NEW_HINT_POST");
    expect(second.requests).not.toContain("NEW_HINT_SAVE");
    expect(await read(cwd, `${CATALOG}/de.json`)).toBe('{\n  "post": "translated catalog:0",\n  "save": "translated catalog:0"\n}\n');
  });

  it("looks for the automatic file beside the source catalog in the --base directory", async () => {
    const cwd = await tmpProjectWithAstroConfig({
      defaultLocale: "en",
      locales: ["en", "de"],
      polystellaConfig: config(),
      files: {
        "locales/en.json": `{ "home": "Home" }\n`,
        "locales/de.json": `{ "home": "" }\n`,
        "locales/en.context.json": `{ "home": "HINT_FROM_BASE_DIR" }\n`,
        [`${CATALOG}/en.context.json`]: `{ "home": "HINT_FROM_DEFAULT_DIR" }\n`,
      },
    });
    const result = await translate(cwd, { base: "locales" });
    expect(result.code).toBe(0);
    expect(result.log).toContain("using 1 hint(s) from locales/en.context.json");
    expect(result.requests).toContain("HINT_FROM_BASE_DIR");
    expect(result.requests).not.toContain("HINT_FROM_DEFAULT_DIR");
  });

  it("still sends hints when --locale restricts the run", async () => {
    const cwd = await tmpProjectWithAstroConfig({
      defaultLocale: "en",
      locales: ["en", "de", "fr"],
      polystellaConfig: config(),
      files: {
        [`${CATALOG}/en.json`]: `{ "home": "Home" }\n`,
        [`${CATALOG}/de.json`]: `{ "home": "" }\n`,
        [`${CATALOG}/fr.json`]: `{ "home": "" }\n`,
        [`${CATALOG}/en.context.json`]: `{ "home": "${SENTINEL}" }\n`,
      },
    });
    const result = await translate(cwd, { locale: "fr" });
    expect(result.code).toBe(0);
    expect(result.requests).toContain(SENTINEL);
    expect(await read(cwd, `${CATALOG}/de.json`)).not.toContain("translated");
    expect(await read(cwd, `${CATALOG}/fr.json`)).toContain("translated catalog:0");
  });

  it("fails on a malformed context file even when every locale is already complete", async () => {
    const cwd = await tmpProjectWithAstroConfig({
      defaultLocale: "en",
      locales: ["en", "de"],
      polystellaConfig: config(),
      files: {
        [`${CATALOG}/en.json`]: `{ "home": "Home" }\n`,
        [`${CATALOG}/de.json`]: `{ "home": "Startseite" }\n`,
        [`${CATALOG}/en.context.json`]: `{ "home": 3 }\n`,
      },
    });
    const result = await translate(cwd);
    expect(result.code).toBe(1);
    expect(result.err).toContain(`context file ${CATALOG}/en.context.json: catalog value at "home" must be a string`);
    expect(result.requests).toBe("");
  });

  it("uses an absolute catalog.contextFile outside the project root", async () => {
    const outside = await mkdtemp(path.join(os.tmpdir(), "polystella-context-outside-"));
    const hintsFile = path.join(outside, "hints.json");
    await writeFile(hintsFile, `{ "home": "HINT_FROM_OUTSIDE_ROOT" }\n`, "utf8");
    const cwd = await tmpProjectWithAstroConfig({
      defaultLocale: "en",
      locales: ["en", "de"],
      polystellaConfig: config(`catalog: { contextFile: ${JSON.stringify(hintsFile)} },`),
      files: { [`${CATALOG}/en.json`]: `{ "home": "Home" }\n`, [`${CATALOG}/de.json`]: `{ "home": "" }\n` },
    });
    const result = await translate(cwd);
    expect(result.code).toBe(0);
    expect(result.log).toContain(`using 1 hint(s) from ${hintsFile}.`);
    expect(result.requests).toContain("HINT_FROM_OUTSIDE_ROOT");
  });

  it("is never a locale to sync-ui, check-ui or translate-ui --sync-only", async () => {
    const files = {
      [`${CATALOG}/en.json`]: `{\n  "home": "Home"\n}\n`,
      [`${CATALOG}/de.json`]: `{\n  "home": "Startseite"\n}\n`,
      [`${CATALOG}/en.context.json`]: `{ "home": "${SENTINEL}", "stale": "${SENTINEL}" }\n`,
      [`${CATALOG}/de.context.json`]: `{ "unrelated": 1 }\n`,
    };
    const cwd = await tmpProjectWithAstroConfig({ defaultLocale: "en", locales: ["en", "de"], files });
    const err = vi.fn();
    expect(await runSyncUi({ check: true, help: false }, { cwd, log: vi.fn(), err })).toBe(0);
    expect(await runSyncUi({ check: false, help: false }, { cwd, log: vi.fn(), err })).toBe(0);
    expect(await runCheckUi({ help: false }, { cwd, log: vi.fn(), err })).toBe(0);
    expect(await runTranslateUi({ syncOnly: true, help: false }, { cwd, log: vi.fn(), warn: vi.fn(), err })).toBe(0);
    expect(err).not.toHaveBeenCalled();
    for (const [file, contents] of Object.entries(files)) expect(await read(cwd, file)).toBe(contents);
  });
});

describe("translate-ui retries and provider failures", () => {
  const CATALOG = "src/content/i18n";
  const CONFIG = `export default {
  maxRetries: 1,
  provider: { kind: "workers-ai", accountId: "a", apiToken: "t", endpoint: "https://example.test/workers-ai", model: "fake/model" },
};
`;
  const reply = (response: string) =>
    new Response(JSON.stringify({ success: true, result: { response, usage: { prompt_tokens: 10, completion_tokens: 5 } } }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });

  async function translate(cwd: string, respond: (request: { system: string; user: string }, index: number) => Response) {
    const requests: Array<{ system: string; user: string }> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      const { messages } = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: string }> };
      const content = (role: string) => messages.find((message) => message.role === role)?.content ?? "";
      const request = { system: content("system"), user: content("user") };
      requests.push(request);
      return respond(request, requests.length - 1);
    }) as typeof fetch;
    try {
      const [log, warn, err] = [vi.fn(), vi.fn(), vi.fn()];
      const code = await runTranslateUi({ syncOnly: false, help: false }, { cwd, log, warn, err });
      const text = (fn: typeof log) => fn.mock.calls.map((call) => String(call[0])).join("\n");
      return { code, requests, log: text(log), warn: text(warn), err: text(err) };
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  it("resends only the key that lost its placeholder, with its own hint, and writes the key that passed before exiting 2", async () => {
    const cwd = await tmpProjectWithAstroConfig({
      defaultLocale: "en",
      locales: ["en", "de"],
      polystellaConfig: CONFIG,
      files: {
        [`${CATALOG}/en.json`]: `{\n  "save": "Save",\n  "greeting": "Hello {{name}}"\n}\n`,
        [`${CATALOG}/en.context.json`]: `{ "save": "Button that saves the draft.", "greeting": "Shown after sign-in." }\n`,
        [`${CATALOG}/de.json`]: `{\n  "save": "",\n  "greeting": ""\n}\n`,
      },
    });
    const replies = ["@@catalog:0@@\nSpeichern\n\n@@catalog:1@@\nHallo", "@@catalog:1@@\nHallo du"];
    const result = await translate(cwd, (_request, index) => reply(replies[index] ?? "no reply scripted"));

    expect(result.code).toBe(2);
    // maxRetries 1: the first request and one corrective resend.
    expect(result.requests).toHaveLength(2);
    const [first, resend] = result.requests;
    expect(first?.system).toContain("Button that saves the draft.");
    expect(resend?.user).toContain("@@catalog:1@@\nHello {{name}}");
    expect(resend?.user).not.toContain("@@catalog:0@@");
    expect(resend?.system).toContain("Shown after sign-in.");
    expect(resend?.system).not.toContain("Button that saves the draft.");
    expect(resend?.system).toContain("Previous answer: Hallo");
    expect(result.warn).toContain("greeting: missing {{name}}");
    expect(result.log).toContain("translate-ui: usage — 2 model calls, 20 input / 10 output tokens");
    expect(await readFile(path.resolve(cwd, `${CATALOG}/de.json`), "utf8")).toBe('{\n  "save": "Speichern",\n  "greeting": ""\n}\n');
  });

  it("leaves a key empty, prints why and exits 2 when the model keeps returning the sentence unchanged", async () => {
    const sentence = "The museum opens every morning at nine.";
    const cwd = await tmpProjectWithAstroConfig({
      defaultLocale: "en",
      locales: ["en", "de"],
      polystellaConfig: CONFIG,
      files: {
        [`${CATALOG}/en.json`]: JSON.stringify({ save: "Save", opening: sentence }),
        [`${CATALOG}/de.json`]: JSON.stringify({ save: "", opening: "" }),
      },
    });
    const result = await translate(cwd, ({ user }) =>
      reply(`${user.includes("@@catalog:0@@") ? "@@catalog:0@@\nSpeichern\n\n" : ""}@@catalog:1@@\n${sentence}`),
    );

    expect(result.code).toBe(2);
    expect(result.requests).toHaveLength(2);
    expect(result.requests[1]?.system).toContain("Problem: this is still the source text; translate it");
    expect(result.warn).toContain(
      "opening: this is still the source text; if it should stay the same, add its words to the glossary's do-not-translate list",
    );
    expect(JSON.parse(await readFile(path.resolve(cwd, `${CATALOG}/de.json`), "utf8"))).toEqual({ save: "Speichern", opening: "" });
  });

  it("leaves a locale's file untouched and exits 2 when its provider calls keep failing, and still writes the other locale", async () => {
    const before = `{\n  "save": ""\n}\n`;
    const cwd = await tmpProjectWithAstroConfig({
      defaultLocale: "en",
      locales: ["en", "de", "fr"],
      polystellaConfig: CONFIG,
      files: { [`${CATALOG}/en.json`]: `{\n  "save": "Save"\n}\n`, [`${CATALOG}/de.json`]: before, [`${CATALOG}/fr.json`]: before },
    });
    const result = await translate(cwd, ({ system }) =>
      system.includes("German") ? new Response("upstream unavailable", { status: 503 }) : reply("@@catalog:0@@\nEnregistrer"),
    );

    expect(result.code).toBe(2);
    expect(result.requests.filter(({ system }) => system.includes("German"))).toHaveLength(2);
    expect(result.err).toMatch(/de failed: .*503/);
    expect(await readFile(path.resolve(cwd, `${CATALOG}/de.json`), "utf8")).toBe(before);
    expect(await readFile(path.resolve(cwd, `${CATALOG}/fr.json`), "utf8")).toBe('{\n  "save": "Enregistrer"\n}\n');
  });
});
