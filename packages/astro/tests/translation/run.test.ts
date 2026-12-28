import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resolveOptions } from "../../src/config/options.js";
import { jsonAdapter } from "../../src/parsing/adapters/json.js";
import { markdownAdapter } from "../../src/parsing/adapters/markdown.js";
import * as mdxRules from "../../src/parsing/mdx-rules.js";
import * as registry from "../../src/parsing/registry.js";
import { runTranslationPass } from "../../src/translation/run.js";
import type { Logger, Translator } from "@cloudflare/polystella-core";
import type { R2Client, R2GetResult } from "../../src/storage/r2.js";
import { computeBuildReportTotals } from "../../src/storage/report.js";

// Records the options of reads for paths a test registers; every read still goes to the real readFile.
const recordedReads = vi.hoisted(() => new Map<string, unknown[]>());
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readFile: (...args: Parameters<typeof actual.readFile>) => {
      const [file, options] = args;
      if (typeof file === "string") recordedReads.get(file)?.push(options);
      return actual.readFile(...args);
    },
  };
});

/**
 * `runTranslationPass` integration tests.
 *
 * We exercise the orchestrator end-to-end against a temp source dir,
 * a stub translator, and an in-memory R2 fake. Hooks into branch
 * isolation (`prefix`, `readFallbackPrefixes`, `readOnly`) are tested
 * here at the orchestrator level — the per-pair contracts are still
 * covered by `cache.test.ts` and `prune.test.ts`.
 *
 * The orchestrator IS what wires those knobs together; if any rung
 * of the ladder is missed (e.g. config knob set, but never threaded
 * into `translateOrLoadFromCache`), only an integration test
 * surfaces it.
 */

const NULL_LOGGER: Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

interface InMemoryR2Object {
  body: Uint8Array;
  metadata: Record<string, string>;
}

function makeInMemoryR2() {
  const store = new Map<string, InMemoryR2Object>();
  const calls = { get: 0, put: 0, list: 0, del: 0, exists: 0 };
  const getKeys: string[] = [];
  const client: R2Client = {
    async exists(key) {
      calls.exists++;
      return store.has(key);
    },
    async get(key) {
      calls.get++;
      getKeys.push(key);
      const obj = store.get(key);
      if (!obj) return null;
      const result: R2GetResult = {
        body: obj.body,
        contentType: "text/markdown; charset=utf-8",
        etag: null,
        metadata: obj.metadata,
      };
      return result;
    },
    async put(key, body, opts) {
      calls.put++;
      const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
      store.set(key, {
        body: bytes,
        metadata: { ...(opts?.metadata ?? {}) },
      });
    },
    async list(prefix) {
      calls.list++;
      return [...store.entries()]
        .filter(([k]) => k.startsWith(prefix))
        .map(([k, v]) => ({
          key: k,
          size: v.body.length,
          lastModified: new Date(0),
          etag: "",
        }));
    },
    async del(key) {
      calls.del++;
      store.delete(key);
    },
  };
  return { client, store, calls, getKeys };
}

function makeStubTranslator(modelId = "stub/echo-1") {
  const t = {
    modelId,
    calls: 0,
    async translate(_systemPrompt: string, userPrompt: string) {
      t.calls++;
      // Echo each `@@<id>@@` block back with a `TR:` prefix.
      const blocks: string[] = [];
      const re = /^@@([^@\n]+?)@@\s*\n([\s\S]*?)(?=\n@@|$)/gm;
      let m: RegExpExecArray | null;
      while ((m = re.exec(userPrompt)) !== null) {
        const id = m[1]!.trim();
        const text = (m[2] ?? "").trim();
        blocks.push(`@@${id}@@\nTR:${text}`);
      }
      return blocks.join("\n\n");
    },
  };
  return t as Translator & { calls: number };
}

const SAMPLE_MD = ["---", "title: Hello", "---", "", "First paragraph.", "", "Second paragraph.", ""].join("\n");

let tempRoots: string[] = [];

async function makeProjectFixture(opts: { files: Record<string, string> }): Promise<{ rootDir: string; stagingDir: string }> {
  const rootDir = await mkdtemp(path.join(tmpdir(), "polystella-run-"));
  tempRoots.push(rootDir);
  for (const [rel, content] of Object.entries(opts.files)) {
    const abs = path.join(rootDir, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, content, "utf8");
  }
  const stagingDir = path.join(rootDir, ".astro", "i18n-staging");
  return { rootDir, stagingDir };
}

beforeEach(() => {
  tempRoots = [];
});

afterEach(async () => {
  vi.unstubAllGlobals();
  // Best-effort cleanup; rmdir failures are non-fatal because the
  // OS will reap the temp dir later.
  for (const root of tempRoots) {
    try {
      const { rm } = await import("node:fs/promises");
      await rm(root, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe("runTranslationPass — staging output", () => {
  it("writes translated bytes to <stagingDir>/<locale>/<source> for each locale", async () => {
    const { rootDir, stagingDir } = await makeProjectFixture({
      files: { "content/publications/sample.md": SAMPLE_MD },
    });
    const r2 = makeInMemoryR2();
    const ptBR = makeStubTranslator("stub/pt-BR-1");
    const jaJP = makeStubTranslator("stub/ja-JP-1");

    const resolved = resolveOptions(
      {
        sourceDir: "./content",
        include: ["**/*.md"],
        // Schema requires r2 fields when r2 block is present; we
        // skip the block entirely (caching handled via r2Override).
      },
      { defaultLocale: "en-US", locales: ["en-US", "pt-BR", "ja-JP"] },
    );
    // Schema requires `provider` for live mode; we satisfy by
    // injecting translator overrides AND faking the provider field
    // — but the schema makes provider optional, so we can leave it
    // unset if we use translatorOverrides + dryRun=false. The
    // run-pass guard `liveMode = provider !== undefined && !dryRun`
    // means we need to set provider in resolved options. Patch it.
    resolved.provider = {
      kind: "workers-ai",
      accountId: "fake",
      apiToken: "fake",
      model: "stub/default",
      maxTokens: 8192,
      batchInputTokenBudget: 4000,
    };

    const result = await runTranslationPass({
      resolved,
      rootDir,
      stagingDir,
      logger: NULL_LOGGER,
      polystellaVersion: "0.2.0",
      r2Override: r2.client,
      translatorOverrides: new Map([
        ["pt-BR", ptBR],
        ["ja-JP", jaJP],
      ]),
    });

    expect(result.liveRan).toBe(true);
    // 1 source × 2 target locales = 2 entries.
    expect(result.entries).toHaveLength(2);
    expect(result.counts.miss).toBe(2);
    expect(result.counts.hit).toBe(0);
    expect(ptBR.calls).toBe(1);
    expect(jaJP.calls).toBe(1);

    // Both staged files exist with translated content.
    const ptBody = await readFile(path.join(stagingDir, "pt-BR", "publications/sample.md"), "utf8");
    const jaBody = await readFile(path.join(stagingDir, "ja-JP", "publications/sample.md"), "utf8");
    expect(ptBody).toContain("TR:");
    expect(jaBody).toContain("TR:");
  });

  it("translates MDX static data, configured props, and restores inline JSX placeholders", async () => {
    const mdx = [
      "---",
      "title: MDX Sample",
      "---",
      "",
      'export const features = [{ title: "Fast setup", description: "Start quickly.", icon: "rocket" }];',
      "",
      "# MDX Sample",
      "",
      "This feature is <Badge>new</Badge> and experimental.",
      "",
      '<Callout title="Beta notice" type="warning" />',
      "",
    ].join("\n");
    const { rootDir, stagingDir } = await makeProjectFixture({
      files: { "content/docs/sample.mdx": mdx },
    });
    const r2 = makeInMemoryR2();
    const translator = makeStubTranslator("stub/mdx-1");
    const resolved = resolveOptions(
      {
        sourceDir: "./content",
        include: ["**/*.mdx"],
        markdown: {
          keys: { "docs/**": ["title"] },
          mdx: {
            components: { Callout: { props: ["title"] } },
            data: { "docs/**": { features: ["[].title", "[].description"] } },
          },
        },
      },
      { defaultLocale: "en-US", locales: ["en-US", "pt-BR"] },
    );
    resolved.provider = {
      kind: "workers-ai",
      accountId: "fake",
      apiToken: "fake",
      model: "stub/mdx-1",
      maxTokens: 8192,
      batchInputTokenBudget: 4000,
    };

    await runTranslationPass({
      resolved,
      rootDir,
      stagingDir,
      logger: NULL_LOGGER,
      polystellaVersion: "0.2.0",
      r2Override: r2.client,
      translatorOverrides: new Map([["pt-BR", translator]]),
    });

    const staged = await readFile(path.join(stagingDir, "pt-BR", "docs/sample.mdx"), "utf8");
    expect(staged).toContain("title: TR:MDX Sample");
    expect(staged).toContain('title: "TR:Fast setup"');
    expect(staged).toContain('description: "TR:Start quickly."');
    expect(staged).toContain('icon: "rocket"');
    expect(staged).toContain("TR:This feature is <Badge>new</Badge> and experimental.");
    expect(staged).toContain('title="TR:Beta notice"');
    expect(staged).toContain('type="warning"');
  });

  it("rewrites source-relative MDX ESM imports only in staged bytes", async () => {
    const mdx = [
      "---",
      "title: Import Sample",
      "---",
      "",
      'import Callout from "../../components/Callout.astro";',
      "import iconUrl from '../../assets/icon.svg?url';",
      'export { helper } from "../../lib/helper.js";',
      'import pkg from "pkg";',
      "",
      "# Import Sample",
      "",
      "Body copy.",
      "",
    ].join("\n");
    const { rootDir, stagingDir } = await makeProjectFixture({
      files: { "src/content/docs/sample.mdx": mdx },
    });
    const r2 = makeInMemoryR2();
    const translator = makeStubTranslator("stub/mdx-imports-1");
    const resolved = resolveOptions(
      {
        sourceDir: "./src/content",
        include: ["**/*.mdx"],
        markdown: {
          keys: { "docs/**": ["title"] },
        },
      },
      { defaultLocale: "en-US", locales: ["en-US", "pt-BR"] },
    );
    resolved.provider = {
      kind: "workers-ai",
      accountId: "fake",
      apiToken: "fake",
      model: "stub/mdx-imports-1",
      maxTokens: 8192,
      batchInputTokenBudget: 4000,
    };

    await runTranslationPass({
      resolved,
      rootDir,
      stagingDir,
      logger: NULL_LOGGER,
      polystellaVersion: "0.2.0",
      r2Override: r2.client,
      translatorOverrides: new Map([["pt-BR", translator]]),
    });

    const staged = await readFile(path.join(stagingDir, "pt-BR", "docs/sample.mdx"), "utf8");
    expect(staged).toContain('import Callout from "../../../../src/components/Callout.astro";');
    expect(staged).toContain("import iconUrl from '../../../../src/assets/icon.svg?url';");
    expect(staged).toContain('export { helper } from "../../../../src/lib/helper.js";');
    expect(staged).toContain('import pkg from "pkg";');

    const cached = [...r2.store.values()].at(0);
    if (cached === undefined) throw new Error("expected translated bytes to be cached");
    const cachedBody = new TextDecoder().decode(cached.body);
    expect(cachedBody).toContain("aiTranslated: true");
    expect(cachedBody).toContain("aiTranslationModel: stub/mdx-imports-1");
    expect(cachedBody).toMatch(/aiTranslatedAt: \d{4}-\d{2}-\d{2}T/);
    expect(cachedBody).toContain('import Callout from "../../components/Callout.astro";');
    expect(cachedBody).not.toContain("../../../../src/components/Callout.astro");
  });

  it("a second run on unchanged input is all cache hits (translator never called)", async () => {
    const { rootDir, stagingDir } = await makeProjectFixture({
      files: { "content/publications/sample.md": SAMPLE_MD },
    });
    const r2 = makeInMemoryR2();
    const translator = makeStubTranslator("stub/m1");

    const resolved = resolveOptions(
      { sourceDir: "./content", include: ["**/*.md"] },
      { defaultLocale: "en-US", locales: ["en-US", "pt-BR"] },
    );
    resolved.provider = {
      kind: "workers-ai",
      accountId: "fake",
      apiToken: "fake",
      model: "stub/m1",
      maxTokens: 8192,
      batchInputTokenBudget: 4000,
    };

    const overrides = new Map<string, Translator>([["pt-BR", translator]]);

    // First run — cold cache → translates and writes back.
    const first = await runTranslationPass({
      resolved,
      rootDir,
      stagingDir,
      logger: NULL_LOGGER,
      polystellaVersion: "0.2.0",
      r2Override: r2.client,
      translatorOverrides: overrides,
    });
    expect(first.counts.miss).toBe(1);
    expect(first.counts.hit).toBe(0);
    expect(first.counts.localSkipped).toBe(0);
    expect(translator.calls).toBe(1);

    // Reset translator + R2 call counters; store retains the bytes
    // and the staging index file.
    translator.calls = 0;
    r2.calls.get = 0;

    // Second run on the same input + same staging dir — the local
    // staging index short-circuits the pair before any R2 call.
    const second = await runTranslationPass({
      resolved,
      rootDir,
      stagingDir,
      logger: NULL_LOGGER,
      polystellaVersion: "0.2.0",
      r2Override: r2.client,
      translatorOverrides: overrides,
    });
    expect(second.counts.localSkipped).toBe(1);
    expect(second.counts.hit).toBe(0);
    expect(second.counts.miss).toBe(0);
    expect(translator.calls).toBe(0);
    // Crucially: zero R2 GETs on the second run. The whole point of
    // the local cache is to avoid the round-trip when nothing changed.
    expect(r2.calls.get).toBe(0);
  });

  it("separates cache keys by markdown parser policy", async () => {
    const { rootDir, stagingDir } = await makeProjectFixture({
      files: { "content/publications/sample.md": SAMPLE_MD },
    });
    const r2 = makeInMemoryR2();

    const makeResolved = (parser: "satteri" | "remark") => {
      const resolved = resolveOptions(
        {
          sourceDir: "./content",
          include: ["**/*.md"],
          markdown: { parser },
        },
        { defaultLocale: "en-US", locales: ["en-US", "pt-BR"] },
      );
      resolved.provider = {
        kind: "workers-ai",
        accountId: "fake",
        apiToken: "fake",
        model: "stub/parser-policy-1",
        maxTokens: 8192,
        batchInputTokenBudget: 4000,
      };
      return resolved;
    };

    await runTranslationPass({
      resolved: makeResolved("satteri"),
      rootDir,
      stagingDir,
      logger: NULL_LOGGER,
      polystellaVersion: "0.2.0",
      r2Override: r2.client,
      translatorOverrides: new Map([["pt-BR", makeStubTranslator("stub/parser-policy-1")]]),
    });

    await runTranslationPass({
      resolved: makeResolved("remark"),
      rootDir,
      stagingDir,
      logger: NULL_LOGGER,
      polystellaVersion: "0.2.0",
      r2Override: r2.client,
      translatorOverrides: new Map([["pt-BR", makeStubTranslator("stub/parser-policy-1")]]),
    });

    expect(r2.store.size).toBe(2);
    const keys = [...r2.store.keys()];
    expect(keys[0]).not.toBe(keys[1]);
  });
});

describe("runTranslationPass — branch-isolation knobs", () => {
  it("readOnly: true skips PUTs but still translates and stages bytes", async () => {
    const { rootDir, stagingDir } = await makeProjectFixture({
      files: { "content/publications/sample.md": SAMPLE_MD },
    });
    const r2 = makeInMemoryR2();
    const translator = makeStubTranslator("stub/m1");

    const resolved = resolveOptions(
      {
        sourceDir: "./content",
        include: ["**/*.md"],
        r2: {
          accountId: "fake",
          bucket: "preview-bucket",
          accessKeyId: "fake",
          secretAccessKey: "fake",
          prefix: "previews/feat-x/i18n/",
          readOnly: true,
        },
      },
      { defaultLocale: "en-US", locales: ["en-US", "pt-BR"] },
    );
    resolved.provider = {
      kind: "workers-ai",
      accountId: "fake",
      apiToken: "fake",
      model: "stub/m1",
      maxTokens: 8192,
      batchInputTokenBudget: 4000,
    };

    const result = await runTranslationPass({
      resolved,
      rootDir,
      stagingDir,
      logger: NULL_LOGGER,
      polystellaVersion: "0.2.0",
      r2Override: r2.client,
      translatorOverrides: new Map([["pt-BR", translator]]),
    });

    // Translator ran (bytes need to come from somewhere) and the
    // staging file landed on disk — but R2 is untouched.
    expect(result.counts.miss).toBe(1);
    expect(translator.calls).toBe(1);
    const staged = await readFile(path.join(stagingDir, "pt-BR", "publications/sample.md"), "utf8");
    expect(staged).toContain("TR:");
    expect(r2.calls.put).toBe(0);
    expect(r2.store.size).toBe(0);
    // No prune call — readOnly forbids the post-translation prune
    // (which would otherwise list + del). The bulk pre-list at the
    // start of the live phase IS allowed: it's a read-only optim
    // that turns per-pair GETs into one list per locale.
    expect(r2.calls.del).toBe(0);
  });

  it("counts pruned variants per locale under a prefix containing regex characters", async () => {
    const { rootDir, stagingDir } = await makeProjectFixture({
      files: { "content/publications/sample.md": SAMPLE_MD },
    });
    const r2 = makeInMemoryR2();
    const prefix = "previews/feat+x.1/i18n/";
    const resolved = resolveOptions(
      {
        sourceDir: "./content",
        include: ["**/*.md"],
        r2: { accountId: "fake", bucket: "b", accessKeyId: "fake", secretAccessKey: "fake", prefix, keepLastN: 1 },
      },
      { defaultLocale: "en-US", locales: ["en-US", "pt-BR", "ja-JP"] },
    );
    resolved.provider = {
      kind: "workers-ai",
      accountId: "fake",
      apiToken: "fake",
      model: "stub/m1",
      maxTokens: 8192,
      batchInputTokenBudget: 4000,
    };
    const run = () =>
      runTranslationPass({
        resolved,
        rootDir,
        stagingDir,
        logger: NULL_LOGGER,
        polystellaVersion: "0.2.0",
        r2Override: r2.client,
        translatorOverrides: new Map([
          ["pt-BR", makeStubTranslator("stub/m1")],
          ["ja-JP", makeStubTranslator("stub/m1")],
        ]),
      });

    const first = await run();
    expect(first.pruning).toEqual({ deletedKeys: [], byLocale: {} });

    // A new source hash adds a second variant per locale; keepLastN: 1 deletes one variant per locale.
    await writeFile(path.join(rootDir, "content/publications/sample.md"), `${SAMPLE_MD}\nThird paragraph.\n`, "utf8");
    const second = await run();

    expect(second.pruning.byLocale).toEqual({ "pt-BR": 1, "ja-JP": 1 });
    expect(second.pruning.deletedKeys).toHaveLength(2);
    expect(second.pruning.deletedKeys.every((key) => key.startsWith(prefix))).toBe(true);
    expect(r2.store.size).toBe(2);
  });

  it("readFallbackPrefixes lets a preview run reuse main's cache without writing", async () => {
    // Seed run uses one staging dir (`<root>/.astro/i18n-staging`),
    // preview run uses a SEPARATE staging dir to simulate a fresh
    // CI checkout where the preview build doesn't see main's local
    // cache index. Otherwise the local-cache layer would short-
    // circuit the pair before R2 is ever queried, defeating the
    // point of testing the R2 fallback path.
    const { rootDir, stagingDir: seedStagingDir } = await makeProjectFixture({
      files: { "content/publications/sample.md": SAMPLE_MD },
    });
    const previewStagingDir = path.join(rootDir, ".astro", "preview-staging");
    const r2 = makeInMemoryR2();
    const translator = makeStubTranslator("stub/m1");

    // Pre-populate "main" prefix as if a prior production build
    // already translated this file. The hash isn't easy to hand-
    // compute here, so we'll do a two-pass setup: run once with
    // the production config to seed the cache, then run again with
    // the preview config and assert the fallback hits.
    const productionResolved = resolveOptions(
      {
        sourceDir: "./content",
        include: ["**/*.md"],
        r2: {
          accountId: "fake",
          bucket: "preview-bucket",
          accessKeyId: "fake",
          secretAccessKey: "fake",
          prefix: "i18n/",
        },
      },
      { defaultLocale: "en-US", locales: ["en-US", "pt-BR"] },
    );
    productionResolved.provider = {
      kind: "workers-ai",
      accountId: "fake",
      apiToken: "fake",
      model: "stub/m1",
      maxTokens: 8192,
      batchInputTokenBudget: 4000,
    };

    // Seed: production-mode run populates `i18n/...` prefix.
    const seed = await runTranslationPass({
      resolved: productionResolved,
      rootDir,
      stagingDir: seedStagingDir,
      logger: NULL_LOGGER,
      polystellaVersion: "0.2.0",
      r2Override: r2.client,
      translatorOverrides: new Map([["pt-BR", translator]]),
    });
    expect(seed.counts.miss).toBe(1);
    expect(translator.calls).toBe(1);
    expect(r2.store.size).toBe(1);

    // Reset: preview-mode run should fallback-hit, no translation.
    translator.calls = 0;
    const previewResolved = resolveOptions(
      {
        sourceDir: "./content",
        include: ["**/*.md"],
        r2: {
          accountId: "fake",
          bucket: "preview-bucket",
          accessKeyId: "fake",
          secretAccessKey: "fake",
          prefix: "previews/feat-x/i18n/",
          readFallbackPrefixes: ["i18n/"],
          readOnly: true,
        },
      },
      { defaultLocale: "en-US", locales: ["en-US", "pt-BR"] },
    );
    previewResolved.provider = productionResolved.provider;

    const previewResult = await runTranslationPass({
      resolved: previewResolved,
      rootDir,
      stagingDir: previewStagingDir,
      logger: NULL_LOGGER,
      polystellaVersion: "0.2.0",
      r2Override: r2.client,
      translatorOverrides: new Map([["pt-BR", translator]]),
    });
    expect(previewResult.counts.hit).toBe(1);
    expect(previewResult.counts.miss).toBe(0);
    expect(previewResult.counts.localSkipped).toBe(0);
    expect(translator.calls).toBe(0);
    // No new objects written — readOnly + cache hit means no PUTs
    // anywhere, ever.
    expect(r2.store.size).toBe(1);
  });
});

describe("runTranslationPass — local staging index", () => {
  // The local index sits at `<stagingDir>/.polystella-index.json`
  // and short-circuits unchanged pairs before they touch R2 or the
  // translator. Three behaviours to pin:
  //   1. Second run with same source = local-skipped (no R2, no
  //      translator).
  //   2. Edited source on a second run = invalidates the index
  //      entry and re-translates.
  //   3. Missing staged file (deleted out-of-band) = treats the
  //      index entry as stale and re-fetches.

  it("a second run with edited source invalidates the index and re-translates", async () => {
    const { rootDir, stagingDir } = await makeProjectFixture({
      files: { "content/publications/sample.md": SAMPLE_MD },
    });
    const r2 = makeInMemoryR2();
    const translator = makeStubTranslator("stub/m1");
    const resolved = resolveOptions(
      { sourceDir: "./content", include: ["**/*.md"] },
      { defaultLocale: "en-US", locales: ["en-US", "pt-BR"] },
    );
    resolved.provider = {
      kind: "workers-ai",
      accountId: "fake",
      apiToken: "fake",
      model: "stub/m1",
      maxTokens: 8192,
      batchInputTokenBudget: 4000,
    };
    const overrides = new Map<string, Translator>([["pt-BR", translator]]);

    await runTranslationPass({
      resolved,
      rootDir,
      stagingDir,
      logger: NULL_LOGGER,
      polystellaVersion: "0.2.0",
      r2Override: r2.client,
      translatorOverrides: overrides,
    });
    expect(translator.calls).toBe(1);
    translator.calls = 0;

    // Edit the source file. The new content hash mismatches the
    // index entry's hash → skip path declines, R2 GET fires (miss
    // because the new hash isn't in R2 either) → translator runs.
    const edited = SAMPLE_MD.replace("First paragraph.", "Edited paragraph.");
    await writeFile(path.join(rootDir, "content/publications/sample.md"), edited, "utf8");

    const second = await runTranslationPass({
      resolved,
      rootDir,
      stagingDir,
      logger: NULL_LOGGER,
      polystellaVersion: "0.2.0",
      r2Override: r2.client,
      translatorOverrides: overrides,
    });
    expect(second.counts.localSkipped).toBe(0);
    expect(second.counts.miss).toBe(1);
    expect(translator.calls).toBe(1);
    // The edited staged file reflects the new content.
    const stagedAfter = await readFile(path.join(stagingDir, "pt-BR", "publications/sample.md"), "utf8");
    expect(stagedAfter).toContain("TR:Edited paragraph");
  });

  it("stores nothing of a page with an untranslated sentence, so the next run translates it again", async () => {
    const sentence = "The bakery opens before sunrise.";
    const { rootDir, stagingDir } = await makeProjectFixture({
      files: { "content/sample.md": `First paragraph.\n\n${sentence}\n` },
    });
    const r2 = makeInMemoryR2();
    const translator = makeStubTranslator("stub/m1");
    const answer = translator.translate.bind(translator);
    let keepsSentence = true;
    translator.translate = async (...args) =>
      (await answer(...args)).replace(`TR:${sentence}`, (translated) => (keepsSentence ? sentence : translated));
    const resolved = resolveOptions(
      { sourceDir: "./content", include: ["**/*.md"], maxRetries: 1 },
      { defaultLocale: "en-US", locales: ["en-US", "pt-BR"] },
    );
    resolved.provider = {
      kind: "workers-ai",
      accountId: "fake",
      apiToken: "fake",
      model: "stub/m1",
      maxTokens: 8192,
      batchInputTokenBudget: 4000,
    };
    const errors: string[] = [];
    const run = (glossary?: { doNotTranslate: string[] }) =>
      runTranslationPass({
        resolved: glossary === undefined ? resolved : { ...resolved, glossary: { inline: { "pt-BR": { version: "1", ...glossary } } } },
        rootDir,
        stagingDir,
        logger: { ...NULL_LOGGER, error: (message) => errors.push(message) },
        polystellaVersion: "0.2.0",
        r2Override: r2.client,
        translatorOverrides: new Map<string, Translator>([["pt-BR", translator]]),
      });
    const staged = path.join(stagingDir, "pt-BR", "sample.md");

    const failed = await run();
    expect(failed.counts).toMatchObject({ failed: 1, miss: 0 });
    expect(failed.entries).toMatchObject([{ outcome: "error", errorMessage: expect.stringContaining(`("${sentence}")`) }]);
    expect(errors).toEqual([expect.stringContaining("add its words to the glossary's do-not-translate list")]);
    expect(translator.calls).toBe(2);
    expect(r2.store.size).toBe(0);
    await expect(readFile(staged, "utf8")).rejects.toThrow("ENOENT");

    expect((await run()).counts).toMatchObject({ failed: 1, localSkipped: 0, hit: 0 });
    expect(translator.calls).toBe(4);

    const listed = await run({ doNotTranslate: [sentence] });
    expect(listed.counts).toMatchObject({ failed: 0, miss: 1 });
    expect(await readFile(staged, "utf8")).toContain(`TR:First paragraph.\n\n${sentence}`);

    keepsSentence = false;
    expect((await run()).counts).toMatchObject({ failed: 0, miss: 1 });
    expect(await readFile(staged, "utf8")).toContain(`TR:${sentence}`);
  });

  it("a missing staged file forces a re-fetch even if the index has an entry", async () => {
    // Operator may have done `rm <stagingDir>/<locale>/<file>`
    // out-of-band (or it got clobbered by a partial extract). The
    // index entry alone doesn't mean the file is on disk — the
    // skip path stats the staged file before short-circuiting.
    const { rootDir, stagingDir } = await makeProjectFixture({
      files: { "content/publications/sample.md": SAMPLE_MD },
    });
    const r2 = makeInMemoryR2();
    const translator = makeStubTranslator("stub/m1");
    const resolved = resolveOptions(
      { sourceDir: "./content", include: ["**/*.md"] },
      { defaultLocale: "en-US", locales: ["en-US", "pt-BR"] },
    );
    resolved.provider = {
      kind: "workers-ai",
      accountId: "fake",
      apiToken: "fake",
      model: "stub/m1",
      maxTokens: 8192,
      batchInputTokenBudget: 4000,
    };
    const overrides = new Map<string, Translator>([["pt-BR", translator]]);

    await runTranslationPass({
      resolved,
      rootDir,
      stagingDir,
      logger: NULL_LOGGER,
      polystellaVersion: "0.2.0",
      r2Override: r2.client,
      translatorOverrides: overrides,
    });
    translator.calls = 0;

    // Delete the staged file but leave the index entry.
    const { rm } = await import("node:fs/promises");
    await rm(path.join(stagingDir, "pt-BR", "publications/sample.md"));

    const second = await runTranslationPass({
      resolved,
      rootDir,
      stagingDir,
      logger: NULL_LOGGER,
      polystellaVersion: "0.2.0",
      r2Override: r2.client,
      translatorOverrides: overrides,
    });
    // R2 has the bytes, so this is a cache hit (not a translator
    // call), but it's NOT a local-skip — the staging file was
    // missing and had to be re-staged from R2.
    expect(second.counts.localSkipped).toBe(0);
    expect(second.counts.hit).toBe(1);
    expect(translator.calls).toBe(0);
    // The staged file is back.
    const stagedAfter = await readFile(path.join(stagingDir, "pt-BR", "publications/sample.md"), "utf8");
    expect(stagedAfter).toContain("TR:");
  });

  it("persists the index across multiple runs (the third run skips again)", async () => {
    const { rootDir, stagingDir } = await makeProjectFixture({
      files: { "content/publications/sample.md": SAMPLE_MD },
    });
    const r2 = makeInMemoryR2();
    const translator = makeStubTranslator("stub/m1");
    const resolved = resolveOptions(
      { sourceDir: "./content", include: ["**/*.md"] },
      { defaultLocale: "en-US", locales: ["en-US", "pt-BR"] },
    );
    resolved.provider = {
      kind: "workers-ai",
      accountId: "fake",
      apiToken: "fake",
      model: "stub/m1",
      maxTokens: 8192,
      batchInputTokenBudget: 4000,
    };
    const overrides = new Map<string, Translator>([["pt-BR", translator]]);

    // Three consecutive identical runs.
    for (let i = 0; i < 3; i++) {
      await runTranslationPass({
        resolved,
        rootDir,
        stagingDir,
        logger: NULL_LOGGER,
        polystellaVersion: "0.2.0",
        r2Override: r2.client,
        translatorOverrides: overrides,
      });
    }
    // Translator was called exactly once (run 1). Runs 2 and 3 hit
    // the local-skip path — meaning the index is being persisted
    // and re-read across invocations.
    expect(translator.calls).toBe(1);
  });
});

describe("runTranslationPass — early returns", () => {
  it("returns liveRan=false when no sources match the include glob", async () => {
    const { rootDir, stagingDir } = await makeProjectFixture({
      files: { "content/something-else.txt": "not markdown" },
    });
    const resolved = resolveOptions(
      { sourceDir: "./content", include: ["**/*.md"] },
      { defaultLocale: "en-US", locales: ["en-US", "pt-BR"] },
    );
    resolved.provider = {
      kind: "workers-ai",
      accountId: "fake",
      apiToken: "fake",
      model: "stub/m1",
      maxTokens: 8192,
      batchInputTokenBudget: 4000,
    };

    const result = await runTranslationPass({
      resolved,
      rootDir,
      stagingDir,
      logger: NULL_LOGGER,
      polystellaVersion: "0.2.0",
    });
    expect(result.liveRan).toBe(false);
    expect(result.entries).toHaveLength(0);
  });

  it("returns liveRan=false when dryRun is enabled (still logs the planned key set)", async () => {
    const { rootDir, stagingDir } = await makeProjectFixture({
      files: { "content/publications/sample.md": SAMPLE_MD },
    });
    const resolved = resolveOptions(
      { sourceDir: "./content", include: ["**/*.md"], dryRun: true },
      { defaultLocale: "en-US", locales: ["en-US", "pt-BR"] },
    );
    resolved.provider = {
      kind: "workers-ai",
      accountId: "fake",
      apiToken: "fake",
      model: "stub/m1",
      maxTokens: 8192,
      batchInputTokenBudget: 4000,
    };

    const result = await runTranslationPass({
      resolved,
      rootDir,
      stagingDir,
      logger: NULL_LOGGER,
      polystellaVersion: "0.2.0",
    });
    expect(result.liveRan).toBe(false);
    // No staging output, no entries — but the function ran the
    // dry-run key enumeration without throwing.
    expect(result.entries).toHaveLength(0);
  });

  it("returns the same zeroed result shape on both early returns", async () => {
    const provider = {
      kind: "workers-ai" as const,
      accountId: "fake",
      apiToken: "fake",
      model: "stub/m1",
      maxTokens: 8192,
      batchInputTokenBudget: 4000,
    };
    const zeroCounts = { hit: 0, miss: 0, override: 0, failed: 0, localSkipped: 0 };
    const noSources = await makeProjectFixture({ files: { "content/other.txt": "x" } });
    const dryRun = await makeProjectFixture({
      files: { "content/a.md": "---\ntitle: Skip\nnoTranslate: true\n---\n\nKeep.\n" },
    });

    for (const [fixture, dryRunOption] of [
      [noSources, false],
      [dryRun, true],
    ] as const) {
      const resolved = resolveOptions(
        { sourceDir: "./content", include: ["**/*.md"], dryRun: dryRunOption },
        { defaultLocale: "en-US", locales: ["en-US", "pt-BR"] },
      );
      resolved.provider = provider;
      const result = await runTranslationPass({
        resolved,
        rootDir: fixture.rootDir,
        stagingDir: fixture.stagingDir,
        logger: NULL_LOGGER,
        polystellaVersion: "0.2.0",
      });
      expect(result).toMatchObject({ liveRan: false, noTranslateSources: 0, counts: zeroCounts, entries: [], glossariesForReport: {} });
      expect(result.touchedPairs.size).toBe(0);
      expect(result.glossariesByLocale).toBeInstanceOf(Map);
      expect(result.glossaryHashByLocale.get("pt-BR")).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("reports liveRan and the noTranslate source count on a live run", async () => {
    const { rootDir, stagingDir } = await makeProjectFixture({
      files: {
        "content/keep.md": SAMPLE_MD,
        "content/skip.md": "---\ntitle: Skip\nnoTranslate: true\n---\n\nKeep me.\n",
      },
    });
    const resolved = resolveOptions(
      { sourceDir: "./content", include: ["**/*.md"] },
      { defaultLocale: "en-US", locales: ["en-US", "pt-BR", "ja-JP"] },
    );
    resolved.provider = {
      kind: "workers-ai",
      accountId: "fake",
      apiToken: "fake",
      model: "stub/default",
      maxTokens: 8192,
      batchInputTokenBudget: 4000,
    };

    const result = await runTranslationPass({
      resolved,
      rootDir,
      stagingDir,
      logger: NULL_LOGGER,
      polystellaVersion: "0.2.0",
      r2Override: makeInMemoryR2().client,
      translatorOverrides: new Map([
        ["pt-BR", makeStubTranslator()],
        ["ja-JP", makeStubTranslator()],
      ]),
    });

    // One source is skipped once (not once per locale); the other is translated into both locales.
    expect(result).toMatchObject({ liveRan: true, noTranslateSources: 1 });
    expect(result.counts.miss).toBe(2);
    expect(result.entries).toHaveLength(4);
    expect(result.touchedPairs.size).toBeGreaterThan(0);
  });

  it("logs redacted glossary sources during dry runs", async () => {
    const { rootDir, stagingDir } = await makeProjectFixture({
      files: { "content/publications/sample.md": SAMPLE_MD },
    });
    const resolved = resolveOptions(
      {
        sourceDir: "./content",
        include: ["**/*.md"],
        dryRun: true,
        glossary: { http: { url: "https://example.com/glossaries/{locale}.yaml?token=do-not-log" } },
      },
      { defaultLocale: "en-US", locales: ["en-US", "pt-BR"] },
    );
    const info: string[] = [];
    const logger: Logger = { ...NULL_LOGGER, info: (message) => info.push(message) };
    vi.stubGlobal("fetch", async () => new Response("notes: Test glossary"));

    await runTranslationPass({
      resolved,
      rootDir,
      stagingDir,
      logger,
      polystellaVersion: "0.2.0",
    });

    expect(info).toContain("dry-run: glossary pt-BR from https://example.com/glossaries/pt-BR.yaml");
    expect(info.join("\n")).not.toContain("do-not-log");
  });

  it("logs a redacted bundle source label during dry runs", async () => {
    const { rootDir, stagingDir } = await makeProjectFixture({
      files: { "content/publications/sample.md": SAMPLE_MD },
    });
    const resolved = resolveOptions(
      {
        sourceDir: "./content",
        include: ["**/*.md"],
        dryRun: true,
        glossary: { bundle: { url: "https://example.com/glossaries/blog.json?token=do-not-log" } },
      },
      { defaultLocale: "en-US", locales: ["en-US", "pt-BR"] },
    );
    const info: string[] = [];
    const logger: Logger = { ...NULL_LOGGER, info: (message) => info.push(message) };
    vi.stubGlobal("fetch", async () => Response.json({ locales: { "pt-BR": { notes: "Test glossary" } } }));

    await runTranslationPass({ resolved, rootDir, stagingDir, logger, polystellaVersion: "0.2.0" });

    expect(info).toContain("dry-run: glossary pt-BR from https://example.com/glossaries/blog.json#pt-BR");
    expect(info.join("\n")).not.toContain("do-not-log");
  });
});

describe("runTranslationPass — model settings", () => {
  it("leaves cache keys and glossary hashes unchanged when temperature or timeouts change", async () => {
    const { rootDir, stagingDir } = await makeProjectFixture({ files: { "content/publications/sample.md": SAMPLE_MD } });
    const i18n = { defaultLocale: "en-US", locales: ["en-US", "pt-BR"] };
    const glossary = { inline: { "pt-BR": { version: "1", doNotTranslate: ["PolyStella"], preferredTranslations: {}, notes: "" } } };
    const provider = { kind: "workers-ai", accountId: "fake", apiToken: "fake", model: "@cf/model" };

    async function planned(settings: Record<string, number>) {
      const lines: string[] = [];
      const logger: Logger = { ...NULL_LOGGER, debug: (message) => lines.push(message) };
      vi.stubEnv("LOG_LEVEL", "debug");
      const resolved = resolveOptions(
        { sourceDir: "./content", include: ["**/*.md"], dryRun: true, glossary, provider: { ...provider, ...settings } },
        i18n,
      );
      const result = await runTranslationPass({ resolved, rootDir, stagingDir, logger, polystellaVersion: "0.2.0" });
      return { keys: lines.filter((line) => line.startsWith("would check cache for ")), hashes: result.glossaryHashByLocale };
    }

    const plain = await planned({});
    const tuned = await planned({ temperature: 0.3, timeoutMs: 120_000, firstTokenTimeoutMs: 20_000, idleTimeoutMs: 10_000 });
    expect(plain.keys).toHaveLength(1);
    expect(tuned.keys).toEqual(plain.keys);
    expect(tuned.hashes).toEqual(plain.hashes);
  });
});

describe("runTranslationPass — URL rewriting", () => {
  // End-to-end: prove the pipeline ties `markdown.urls` /
  // `noPrefixUrls` config to staged-bytes URL rewriting. Each test
  // builds a tiny project with a known frontmatter URL and inspects
  // the staged file.

  // A minimal markdown source with a frontmatter URL field. The body
  // also has an internal link so we can verify both rewrite paths.
  const URL_SAMPLE_MD = [
    "---",
    "title: Hello",
    "heroImage: /images/hero.png",
    "pdfLink: /docs/paper.pdf",
    "---",
    "",
    "See [the API docs](/api-docs) and [the blog](/blog).",
    "",
  ].join("\n");

  it("rewrites configured frontmatter URL keys to be locale-prefixed", async () => {
    const { rootDir, stagingDir } = await makeProjectFixture({
      files: { "content/publications/sample.md": URL_SAMPLE_MD },
    });
    const r2 = makeInMemoryR2();
    const translator = makeStubTranslator("stub/url-1");
    const resolved = resolveOptions(
      {
        sourceDir: "./content",
        include: ["**/*.md"],
        markdown: {
          keys: { "publications/**": ["title"] },
          urls: { "publications/**": ["heroImage", "pdfLink"] },
        },
      },
      { defaultLocale: "en-US", locales: ["en-US", "pt-BR"] },
    );
    resolved.provider = {
      kind: "workers-ai",
      accountId: "fake",
      apiToken: "fake",
      model: "stub/url-1",
      maxTokens: 8192,
      batchInputTokenBudget: 4000,
    };

    await runTranslationPass({
      resolved,
      rootDir,
      stagingDir,
      logger: NULL_LOGGER,
      polystellaVersion: "0.2.0",
      r2Override: r2.client,
      translatorOverrides: new Map([["pt-BR", translator]]),
    });

    const ptBody = await readFile(path.join(stagingDir, "pt-BR", "publications/sample.md"), "utf8");
    expect(ptBody).toContain("heroImage: /pt-BR/images/hero.png");
    expect(ptBody).toContain("pdfLink: /pt-BR/docs/paper.pdf");
    // Body links rewritten by the existing rewriteInternalLinks pass.
    expect(ptBody).toContain("(/pt-BR/api-docs)");
    expect(ptBody).toContain("(/pt-BR/blog)");
  });

  it("honours noPrefixUrls for both frontmatter and body links", async () => {
    const { rootDir, stagingDir } = await makeProjectFixture({
      files: { "content/publications/sample.md": URL_SAMPLE_MD },
    });
    const r2 = makeInMemoryR2();
    const translator = makeStubTranslator("stub/url-2");
    const resolved = resolveOptions(
      {
        sourceDir: "./content",
        include: ["**/*.md"],
        markdown: {
          keys: { "publications/**": ["title"] },
          urls: { "publications/**": ["heroImage", "pdfLink"] },
        },
        // pdfLink-style paths AND body /api-docs are exempt — both
        // should pass through unchanged.
        noPrefixUrls: ["/docs/**", "/api-docs"],
      },
      { defaultLocale: "en-US", locales: ["en-US", "pt-BR"] },
    );
    resolved.provider = {
      kind: "workers-ai",
      accountId: "fake",
      apiToken: "fake",
      model: "stub/url-2",
      maxTokens: 8192,
      batchInputTokenBudget: 4000,
    };

    await runTranslationPass({
      resolved,
      rootDir,
      stagingDir,
      logger: NULL_LOGGER,
      polystellaVersion: "0.2.0",
      r2Override: r2.client,
      translatorOverrides: new Map([["pt-BR", translator]]),
    });

    const ptBody = await readFile(path.join(stagingDir, "pt-BR", "publications/sample.md"), "utf8");
    // Frontmatter: heroImage prefixed (no exemption); pdfLink exempted.
    expect(ptBody).toContain("heroImage: /pt-BR/images/hero.png");
    expect(ptBody).toContain("pdfLink: /docs/paper.pdf");
    // Body: /blog prefixed; /api-docs exempted.
    expect(ptBody).toContain("(/pt-BR/blog)");
    expect(ptBody).toContain("(/api-docs)");
    expect(ptBody).not.toContain("(/pt-BR/api-docs)");
  });

  it("does not bake URL rewrites into cached R2 bytes (cache stays URL-naïve)", async () => {
    // The whole point of running URL rewriting AFTER the cache layer:
    // R2-stored bytes are URL-rewrite-naïve, so editing `noPrefixUrls`
    // doesn't bust the cache. To prove this, we run the same source
    // twice with different `noPrefixUrls` configs and check the cached
    // R2 object stays identical across runs (cache hit, identical
    // bytes), while the staged file reflects each run's exemption.
    const { rootDir, stagingDir } = await makeProjectFixture({
      files: { "content/publications/sample.md": URL_SAMPLE_MD },
    });
    const r2 = makeInMemoryR2();
    const translator = makeStubTranslator("stub/url-3");

    const baseResolved = resolveOptions(
      {
        sourceDir: "./content",
        include: ["**/*.md"],
        markdown: {
          keys: { "publications/**": ["title"] },
          urls: { "publications/**": ["heroImage"] },
        },
      },
      { defaultLocale: "en-US", locales: ["en-US", "pt-BR"] },
    );
    baseResolved.provider = {
      kind: "workers-ai",
      accountId: "fake",
      apiToken: "fake",
      model: "stub/url-3",
      maxTokens: 8192,
      batchInputTokenBudget: 4000,
    };

    // First run, no exemptions: heroImage prefixed.
    await runTranslationPass({
      resolved: baseResolved,
      rootDir,
      stagingDir,
      logger: NULL_LOGGER,
      polystellaVersion: "0.2.0",
      r2Override: r2.client,
      translatorOverrides: new Map([["pt-BR", translator]]),
    });
    expect(translator.calls).toBe(1);
    // Capture cached R2 bytes (only one pt-BR object should exist).
    const r2Keys = [...r2.store.keys()];
    expect(r2Keys).toHaveLength(1);
    const cachedBytesAfterRun1 = new TextDecoder().decode(r2.store.get(r2Keys[0]!)!.body);

    // Second run with `noPrefixUrls` adding heroImage's path. Same
    // source bytes → same cache key → cache HIT, no translator call.
    // Stale staging file gets cleared so we re-stage from scratch.
    const { rootDir: rootDir2, stagingDir: stagingDir2 } = await makeProjectFixture({
      files: { "content/publications/sample.md": URL_SAMPLE_MD },
    });
    const exemptResolved = resolveOptions(
      {
        sourceDir: "./content",
        include: ["**/*.md"],
        markdown: {
          keys: { "publications/**": ["title"] },
          urls: { "publications/**": ["heroImage"] },
        },
        noPrefixUrls: ["/images/**"],
      },
      { defaultLocale: "en-US", locales: ["en-US", "pt-BR"] },
    );
    exemptResolved.provider = baseResolved.provider;
    translator.calls = 0;

    await runTranslationPass({
      resolved: exemptResolved,
      rootDir: rootDir2,
      stagingDir: stagingDir2,
      logger: NULL_LOGGER,
      polystellaVersion: "0.2.0",
      r2Override: r2.client,
      translatorOverrides: new Map([["pt-BR", translator]]),
    });
    expect(translator.calls).toBe(0); // pure cache hit
    // Cached R2 bytes did NOT change.
    const cachedBytesAfterRun2 = new TextDecoder().decode(r2.store.get(r2Keys[0]!)!.body);
    expect(cachedBytesAfterRun2).toBe(cachedBytesAfterRun1);
    // But the staged file reflects the new exemption.
    const ptBody = await readFile(path.join(stagingDir2, "pt-BR", "publications/sample.md"), "utf8");
    expect(ptBody).toContain("heroImage: /images/hero.png");
    expect(ptBody).not.toContain("heroImage: /pt-BR/images/hero.png");
  });

  it("stages a marked override with the mark kept and only its links and imports rewritten", async () => {
    const override = ["---", "title: Manual", "heroImage: /a.png", "---", "", 'import A from "./a.js";', "", "See [docs](/docs).", ""].join(
      "\n",
    );
    const fixture = await makeProjectFixture({
      files: {
        "content/docs/plain.mdx": "---\ntitle: Plain\n---\n\nBody.\n",
        "content/docs/marked.mdx": "---\ntitle: Marked\n---\n\nBody.\n",
        "i18n/overrides/pt-BR/docs/plain.mdx": override,
        "i18n/overrides/pt-BR/docs/marked.mdx": `\uFEFF${override}`,
      },
    });
    const resolved = resolveOptions(
      { sourceDir: "./content", include: ["**/*.mdx"], markdown: { urls: { "docs/**": ["heroImage"] } } },
      { defaultLocale: "en-US", locales: ["en-US", "pt-BR"] },
    );
    resolved.provider = {
      kind: "workers-ai",
      accountId: "fake",
      apiToken: "fake",
      model: "stub/mark-1",
      maxTokens: 8192,
      batchInputTokenBudget: 4000,
    };

    const result = await runTranslationPass({
      resolved,
      rootDir: fixture.rootDir,
      stagingDir: fixture.stagingDir,
      logger: NULL_LOGGER,
      polystellaVersion: "0.2.0",
      r2Override: makeInMemoryR2().client,
      translatorOverrides: new Map([["pt-BR", makeStubTranslator("stub/mark-1")]]),
    });

    expect(result.entries.map((entry) => entry.outcome)).toEqual(["override", "override"]);
    const staged = (name: string) => readFile(path.join(fixture.stagingDir, "pt-BR", `docs/${name}.mdx`), "utf8");
    const plain = await staged("plain");
    expect(plain).toContain("heroImage: /pt-BR/a.png");
    expect(plain).toContain("](/pt-BR/docs)");
    expect(plain).toContain("../../../../content/docs/a.js");
    expect(await staged("marked")).toBe(`\uFEFF${plain}`);
  });
});

describe("runTranslationPass — cancellation", () => {
  it("pre-aborted signal short-circuits before any work", async () => {
    const { rootDir, stagingDir } = await makeProjectFixture({
      files: { "content/publications/sample.md": SAMPLE_MD },
    });
    const resolved = resolveOptions(
      { sourceDir: "./content", include: ["**/*.md"] },
      { defaultLocale: "en-US", locales: ["en-US", "pt-BR"] },
    );
    resolved.provider = {
      kind: "workers-ai",
      accountId: "fake",
      apiToken: "fake",
      model: "stub/m1",
      maxTokens: 8192,
      batchInputTokenBudget: 4000,
    };

    const controller = new AbortController();
    controller.abort(new Error("pre-cancelled"));

    await expect(
      runTranslationPass({
        resolved,
        rootDir,
        stagingDir,
        logger: NULL_LOGGER,
        polystellaVersion: "0.2.0",
        signal: controller.signal,
      }),
    ).rejects.toThrow();
  });

  it("aborting mid-run propagates into the worker pool", async () => {
    const { rootDir, stagingDir } = await makeProjectFixture({
      files: {
        "content/publications/a.md": SAMPLE_MD,
        "content/publications/b.md": SAMPLE_MD,
        "content/publications/c.md": SAMPLE_MD,
      },
    });
    const resolved = resolveOptions(
      { sourceDir: "./content", include: ["**/*.md"], concurrency: 1 },
      { defaultLocale: "en-US", locales: ["en-US", "pt-BR"] },
    );
    resolved.provider = {
      kind: "workers-ai",
      accountId: "fake",
      apiToken: "fake",
      model: "stub/m1",
      maxTokens: 8192,
      batchInputTokenBudget: 4000,
    };

    const controller = new AbortController();
    let calls = 0;
    const translator: Translator = {
      modelId: "stub/m1",
      async translate(_sys, userPrompt) {
        calls++;
        // Abort after the first translator call returns. Subsequent
        // workers should see the signal and bail before calling
        // `translate()` again.
        controller.abort(new Error("user cancelled"));
        const blocks: string[] = [];
        const re = /^@@([^@\n]+?)@@\s*\n([\s\S]*?)(?=\n@@|$)/gm;
        let m: RegExpExecArray | null;
        while ((m = re.exec(userPrompt)) !== null) {
          blocks.push(`@@${m[1]!.trim()}@@\nTR:${(m[2] ?? "").trim()}`);
        }
        return blocks.join("\n\n");
      },
    };

    await expect(
      runTranslationPass({
        resolved,
        rootDir,
        stagingDir,
        logger: NULL_LOGGER,
        polystellaVersion: "0.2.0",
        translatorOverrides: new Map([["pt-BR", translator]]),
        signal: controller.signal,
      }),
    ).rejects.toThrow();
    // Strictly fewer than the 3 pairs we'd have processed without
    // cancellation. Exactly 1 is the strictest assertion we can make
    // (the first pair completes before the abort lands).
    expect(calls).toBeLessThan(3);
  });

  describe("while a source is being prepared", () => {
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    });

    async function runAbortingOnAdapterLookup(opts: { dryRun: boolean; abortOnLookup: number }) {
      const { rootDir, stagingDir } = await makeProjectFixture({
        files: { "content/publications/sample.md": SAMPLE_MD },
      });
      const resolved = resolveOptions(
        { sourceDir: "./content", include: ["**/*.md"], dryRun: opts.dryRun },
        { defaultLocale: "en-US", locales: ["en-US", "pt-BR"] },
      );
      resolved.provider = {
        kind: "workers-ai",
        accountId: "fake",
        apiToken: "fake",
        model: "stub/m1",
        maxTokens: 8192,
        batchInputTokenBudget: 4000,
      };
      const controller = new AbortController();
      const reason = new Error("cancelled by test");
      // The adapter lookup is the last step before the source is read, so aborting here lands inside it.
      const realGetAdapter = registry.getAdapter;
      let lookups = 0;
      vi.spyOn(registry, "getAdapter").mockImplementation((extension) => {
        if (++lookups === opts.abortOnLookup) controller.abort(reason);
        return realGetAdapter(extension);
      });
      const parse = vi.spyOn(markdownAdapter, "parse");
      const r2 = makeInMemoryR2();
      const translator = makeStubTranslator("stub/m1");

      const run = runTranslationPass({
        resolved,
        rootDir,
        stagingDir,
        logger: NULL_LOGGER,
        polystellaVersion: "0.2.0",
        r2Override: r2.client,
        translatorOverrides: new Map([["pt-BR", translator]]),
        signal: controller.signal,
      });
      return { run, parse, r2, translator, stagingDir, reason };
    }

    it("stops a live run before parsing, translating or staging", async () => {
      const { run, parse, r2, translator, stagingDir, reason } = await runAbortingOnAdapterLookup({ dryRun: false, abortOnLookup: 1 });

      await expect(run).rejects.toBe(reason);
      expect(parse).not.toHaveBeenCalled();
      expect(translator.calls).toBe(0);
      expect(r2.calls.put).toBe(0);
      await expect(readFile(path.join(stagingDir, "pt-BR", "publications/sample.md"), "utf8")).rejects.toThrow();
    });

    it("stops a debug dry run before parsing", async () => {
      vi.stubEnv("LOG_LEVEL", "debug");
      // Lookup 1 counts planned pairs; lookup 2 starts preparing the source for the key trace.
      const { run, parse, r2, translator, reason } = await runAbortingOnAdapterLookup({ dryRun: true, abortOnLookup: 2 });

      await expect(run).rejects.toBe(reason);
      expect(parse).not.toHaveBeenCalled();
      expect(translator.calls).toBe(0);
      expect(r2.calls).toEqual({ get: 0, put: 0, list: 0, del: 0, exists: 0 });
    });

    // The abort tests above would also pass through the post-read check alone.
    it.each([
      { run: "live run", dryRun: false },
      { run: "debug dry run", dryRun: true },
    ])("passes the run's own signal to the source read in a $run", async ({ dryRun }) => {
      if (dryRun) vi.stubEnv("LOG_LEVEL", "debug");
      const { rootDir, stagingDir } = await makeProjectFixture({
        files: { "content/publications/sample.md": SAMPLE_MD },
      });
      const resolved = resolveOptions(
        { sourceDir: "./content", include: ["**/*.md"], dryRun },
        { defaultLocale: "en-US", locales: ["en-US", "pt-BR"] },
      );
      resolved.provider = {
        kind: "workers-ai",
        accountId: "fake",
        apiToken: "fake",
        model: "stub/m1",
        maxTokens: 8192,
        batchInputTokenBudget: 4000,
      };
      const sourcePath = path.join(rootDir, "content/publications/sample.md");
      const reads: unknown[] = [];
      recordedReads.set(sourcePath, reads);
      const controller = new AbortController();
      try {
        await runTranslationPass({
          resolved,
          rootDir,
          stagingDir,
          logger: NULL_LOGGER,
          polystellaVersion: "0.2.0",
          r2Override: null,
          translatorOverrides: new Map([["pt-BR", makeStubTranslator()]]),
          signal: controller.signal,
        });
      } finally {
        recordedReads.delete(sourcePath);
      }

      expect(reads).toHaveLength(1);
      expect((reads[0] as { signal?: AbortSignal }).signal).toBe(controller.signal);
    });
  });
});

describe("runTranslationPass — bulk pre-list optimisation", () => {
  it("issues one list() per locale and skips per-pair GETs when cache is empty", async () => {
    const { rootDir, stagingDir } = await makeProjectFixture({
      files: {
        "content/publications/a.md": SAMPLE_MD,
        "content/publications/b.md": SAMPLE_MD,
        "content/publications/c.md": SAMPLE_MD,
      },
    });
    const r2 = makeInMemoryR2();
    const translator = makeStubTranslator("stub/bulk-1");
    const resolved = resolveOptions(
      { sourceDir: "./content", include: ["**/*.md"] },
      { defaultLocale: "en-US", locales: ["en-US", "pt-BR", "ja-JP"] },
    );
    resolved.provider = {
      kind: "workers-ai",
      accountId: "fake",
      apiToken: "fake",
      model: "stub/bulk-1",
      maxTokens: 8192,
      batchInputTokenBudget: 4000,
    };

    await runTranslationPass({
      resolved,
      rootDir,
      stagingDir,
      logger: NULL_LOGGER,
      polystellaVersion: "0.2.0",
      r2Override: r2.client,
      translatorOverrides: new Map([
        ["pt-BR", translator],
        ["ja-JP", translator],
      ]),
    });

    // 2 locales × 1 prefix = 2 list calls (one per locale).
    expect(r2.calls.list).toBe(2);
    // 3 sources × 2 locales = 6 pairs; all cache misses on first run,
    // but the predicate said "no" for each, so ZERO GET round-trips.
    expect(r2.calls.get).toBe(0);
    // All 6 pairs translated and stored.
    expect(translator.calls).toBe(6);
    expect(r2.store.size).toBe(6);
  });

  it("uses the predicate to skip GETs for keys the list never returned", async () => {
    const { rootDir, stagingDir } = await makeProjectFixture({
      files: { "content/publications/sample.md": SAMPLE_MD },
    });
    const r2 = makeInMemoryR2();
    const translator = makeStubTranslator("stub/bulk-2");
    const resolved = resolveOptions(
      { sourceDir: "./content", include: ["**/*.md"] },
      { defaultLocale: "en-US", locales: ["en-US", "pt-BR"] },
    );
    resolved.provider = {
      kind: "workers-ai",
      accountId: "fake",
      apiToken: "fake",
      model: "stub/bulk-2",
      maxTokens: 8192,
      batchInputTokenBudget: 4000,
    };

    // Run once to populate R2.
    await runTranslationPass({
      resolved,
      rootDir,
      stagingDir,
      logger: NULL_LOGGER,
      polystellaVersion: "0.2.0",
      r2Override: r2.client,
      translatorOverrides: new Map([["pt-BR", translator]]),
    });
    expect(translator.calls).toBe(1);

    // Second run, fresh staging dir to bypass local index. The
    // bulk-list predicate sees the cached key → exactly ONE GET to
    // pull the bytes → translator not invoked.
    const { rootDir: rootDir2, stagingDir: stagingDir2 } = await makeProjectFixture({
      files: { "content/publications/sample.md": SAMPLE_MD },
    });
    translator.calls = 0;
    r2.calls.get = 0;
    r2.calls.list = 0;

    await runTranslationPass({
      resolved,
      rootDir: rootDir2,
      stagingDir: stagingDir2,
      logger: NULL_LOGGER,
      polystellaVersion: "0.2.0",
      r2Override: r2.client,
      translatorOverrides: new Map([["pt-BR", translator]]),
    });

    expect(r2.calls.list).toBe(1);
    expect(r2.calls.get).toBe(1); // predicate said yes; GET pulls bytes
    expect(translator.calls).toBe(0);
  });

  it("bulkListOnStart: false disables the pre-list", async () => {
    const { rootDir, stagingDir } = await makeProjectFixture({
      files: { "content/publications/sample.md": SAMPLE_MD },
    });
    const r2 = makeInMemoryR2();
    const translator = makeStubTranslator("stub/bulk-3");
    const resolved = resolveOptions(
      {
        sourceDir: "./content",
        include: ["**/*.md"],
        r2: {
          accountId: "fake",
          bucket: "fake",
          accessKeyId: "fake",
          secretAccessKey: "fake",
          bulkListOnStart: false,
        },
      },
      { defaultLocale: "en-US", locales: ["en-US", "pt-BR"] },
    );
    resolved.provider = {
      kind: "workers-ai",
      accountId: "fake",
      apiToken: "fake",
      model: "stub/bulk-3",
      maxTokens: 8192,
      batchInputTokenBudget: 4000,
    };

    const listsBefore = r2.calls.list;
    await runTranslationPass({
      resolved,
      rootDir,
      stagingDir,
      logger: NULL_LOGGER,
      polystellaVersion: "0.2.0",
      r2Override: r2.client,
      translatorOverrides: new Map([["pt-BR", translator]]),
    });

    // No bulk pre-list happened. The post-translation prune DOES
    // call list() per locale; that one is unrelated to bulkListOnStart.
    // 1 source × 1 locale × prune = 1 list. With bulkListOnStart on
    // we'd have 1 (pre) + 1 (prune) = 2.
    expect(r2.calls.list - listsBefore).toBe(1);
    expect(r2.calls.get).toBeGreaterThan(0);
  });

  it("falls back to per-pair GETs if the pre-list throws", async () => {
    const { rootDir, stagingDir } = await makeProjectFixture({
      files: { "content/publications/sample.md": SAMPLE_MD },
    });
    const r2 = makeInMemoryR2();
    // Override list to throw; verify the run still completes via
    // per-pair GETs.
    r2.client.list = async () => {
      throw new Error("simulated R2 list outage");
    };
    const translator = makeStubTranslator("stub/bulk-4");
    const resolved = resolveOptions(
      { sourceDir: "./content", include: ["**/*.md"] },
      { defaultLocale: "en-US", locales: ["en-US", "pt-BR"] },
    );
    resolved.provider = {
      kind: "workers-ai",
      accountId: "fake",
      apiToken: "fake",
      model: "stub/bulk-4",
      maxTokens: 8192,
      batchInputTokenBudget: 4000,
    };

    const result = await runTranslationPass({
      resolved,
      rootDir,
      stagingDir,
      logger: NULL_LOGGER,
      polystellaVersion: "0.2.0",
      r2Override: r2.client,
      translatorOverrides: new Map([["pt-BR", translator]]),
    });

    // Translation still happened end-to-end via the per-pair GET path.
    expect(result.counts.miss).toBe(1);
    expect(translator.calls).toBe(1);
  });
});

describe("runTranslationPass — batching wire-through", () => {
  // End-to-end check that `runTranslationPass` resolves
  // `groupSegments` + `documentContext` from the markdown adapter
  // and forwards them through `translateOrLoadFromCache` →
  // `translateSegments`. Asserts on translator call shape rather
  // than internals — if any rung of the ladder is missed, the stub
  // translator's recorded prompts surface the gap.

  const MULTI_SECTION_MD = [
    "---",
    "title: Echo State Networks",
    "excerpt: A practical guide to reservoir computing.",
    "---",
    "",
    "# Introduction",
    "",
    "Reservoir computing is a paradigm.",
    "",
    "## Background",
    "",
    "The history of reservoir computing.",
    "",
    "## Method",
    "",
    "We describe the method here.",
    "",
    "## Results",
    "",
    "Results section content.",
  ].join("\n");

  function makeRecordingTranslator(modelId = "stub/recording") {
    const calls: { systemPrompt: string; userPrompt: string }[] = [];
    const t = {
      modelId,
      async translate(systemPrompt: string, userPrompt: string) {
        calls.push({ systemPrompt, userPrompt });
        const blocks: string[] = [];
        const re = /^@@([^@\n]+?)@@\s*\n([\s\S]*?)(?=\n@@|$)/gm;
        let m: RegExpExecArray | null;
        while ((m = re.exec(userPrompt)) !== null) {
          const id = m[1]!.trim();
          const text = (m[2] ?? "").trim();
          blocks.push(`@@${id}@@\nTR:${text}`);
        }
        return blocks.join("\n\n");
      },
    };
    return { translator: t as Translator, calls };
  }

  it("emits a single batch for a small file (no behaviour change vs. today)", async () => {
    const { rootDir, stagingDir } = await makeProjectFixture({
      files: { "content/publications/sample.md": SAMPLE_MD },
    });
    const r2 = makeInMemoryR2();
    const { translator, calls } = makeRecordingTranslator();
    const resolved = resolveOptions(
      {
        sourceDir: "./content",
        include: ["**/*.md"],
      },
      { defaultLocale: "en-US", locales: ["en-US", "pt-BR"] },
    );
    resolved.provider = {
      kind: "workers-ai",
      accountId: "fake",
      apiToken: "fake",
      model: "stub/m1",
      maxTokens: 8192,
      batchInputTokenBudget: 4000,
    };
    await runTranslationPass({
      resolved,
      rootDir,
      stagingDir,
      logger: NULL_LOGGER,
      polystellaVersion: "0.2.0",
      r2Override: r2.client,
      translatorOverrides: new Map([["pt-BR", translator]]),
    });
    // Small file fits in one batch — one network call.
    expect(calls).toHaveLength(1);
    expect(calls[0]?.systemPrompt).not.toMatch(/DOCUMENT CONTEXT/);
  });

  it("injects DOCUMENT CONTEXT into every batch's system prompt when markdown.contextKeys is configured", async () => {
    const { rootDir, stagingDir } = await makeProjectFixture({
      files: { "content/publications/multi.md": MULTI_SECTION_MD },
    });
    const r2 = makeInMemoryR2();
    const { translator, calls } = makeRecordingTranslator();
    const resolved = resolveOptions(
      {
        sourceDir: "./content",
        include: ["**/*.md"],
        markdown: {
          keys: { "publications/**": ["title", "excerpt"] },
          contextKeys: { "publications/**": ["title", "excerpt"] },
        },
      },
      { defaultLocale: "en-US", locales: ["en-US", "pt-BR"] },
    );
    resolved.provider = {
      kind: "workers-ai",
      accountId: "fake",
      apiToken: "fake",
      model: "stub/m1",
      maxTokens: 8192,
      batchInputTokenBudget: 4000,
    };
    await runTranslationPass({
      resolved,
      rootDir,
      stagingDir,
      logger: NULL_LOGGER,
      polystellaVersion: "0.2.0",
      r2Override: r2.client,
      translatorOverrides: new Map([["pt-BR", translator]]),
    });
    // Document context appears in every call's system prompt.
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call.systemPrompt).toContain("DOCUMENT CONTEXT");
      expect(call.systemPrompt).toContain("Title: Echo State Networks");
      expect(call.systemPrompt).toContain("Excerpt: A practical guide to reservoir computing.");
    }
  });

  it("groups by heading: each H2-anchored section translates as its own batch under a tight budget", async () => {
    const { rootDir, stagingDir } = await makeProjectFixture({
      files: { "content/publications/multi.md": MULTI_SECTION_MD },
    });
    const r2 = makeInMemoryR2();
    const { translator, calls } = makeRecordingTranslator();
    const resolved = resolveOptions(
      {
        sourceDir: "./content",
        include: ["**/*.md"],
        markdown: {
          keys: { "publications/**": ["title", "excerpt"] },
        },
      },
      { defaultLocale: "en-US", locales: ["en-US", "pt-BR"] },
    );
    resolved.provider = {
      kind: "workers-ai",
      accountId: "fake",
      apiToken: "fake",
      model: "stub/m1",
      maxTokens: 8192,
      // Tight budget so each heading-anchored group becomes its own batch.
      batchInputTokenBudget: 15,
    };
    await runTranslationPass({
      resolved,
      rootDir,
      stagingDir,
      logger: NULL_LOGGER,
      polystellaVersion: "0.2.0",
      r2Override: r2.client,
      translatorOverrides: new Map([["pt-BR", translator]]),
    });
    // 1 H1 + 3 H2 sections + frontmatter = 5 groups; under a tight
    // budget each becomes its own batch (or fewer if neighbours fit).
    expect(calls.length).toBeGreaterThan(1);
  });
});

describe("runTranslationPass — token usage and cost", () => {
  const PRICE = { inputPerMillion: 1, outputPerMillion: 4 };
  // 1M input + 0.5M output tokens at `PRICE`.
  const REPORTED = { inputTokens: 1_000_000, outputTokens: 500_000 };

  /** Echoes like the stub translator, then reports `info` (when given) for every call. */
  function makeReportingTranslator(modelId: string, info: Record<string, number> | undefined, reply?: string) {
    const stub = makeStubTranslator(modelId);
    const translator: Translator = {
      modelId,
      async translate(systemPrompt, userPrompt, signal, onResponse) {
        const text = await stub.translate(systemPrompt, userPrompt);
        if (info !== undefined) onResponse?.(info);
        return reply ?? text;
      },
    };
    return translator;
  }

  async function setup(provider: Record<string, unknown>, maxRetries: number | "default" = 0) {
    const { rootDir, stagingDir } = await makeProjectFixture({ files: { "content/publications/sample.md": SAMPLE_MD } });
    const resolved = resolveOptions(
      { sourceDir: "./content", include: ["**/*.md"], ...(maxRetries === "default" ? {} : { maxRetries }) },
      { defaultLocale: "en-US", locales: ["en-US", "pt-BR"] },
    );
    resolved.provider = {
      kind: "workers-ai",
      accountId: "fake",
      apiToken: "fake",
      model: "stub/m1",
      maxTokens: 8192,
      batchInputTokenBudget: 4000,
      endpoint: "https://gateway.test/workers-ai",
      ...provider,
    } as NonNullable<typeof resolved.provider>;
    const r2 = makeInMemoryR2();
    const logs: string[] = [];
    const warnings: string[] = [];
    const logger: Logger = { ...NULL_LOGGER, info: (message) => logs.push(message), warn: (message) => warnings.push(message) };
    const run = (translator: Translator) =>
      runTranslationPass({
        resolved,
        rootDir,
        stagingDir,
        logger,
        polystellaVersion: "0.2.0",
        r2Override: r2.client,
        translatorOverrides: new Map([["pt-BR", translator]]),
      });
    return { run, logs, warnings, stagingDir };
  }

  it("puts tokens and list-price cost on ai-translated entries, none on cache hits, and logs a cost line", async () => {
    const { run, logs, stagingDir } = await setup({ prices: { "stub/m1": PRICE } });
    const translator = makeReportingTranslator("stub/m1", REPORTED);

    const first = await run(translator);
    expect(first.entries).toHaveLength(1);
    expect(first.entries[0]).toMatchObject({ outcome: "ai-translated", tokens: { in: 1_000_000, out: 500_000 }, estimatedCostUsd: 3 });
    expect(logs).toContain("AI usage: 1 model call, 1,000,000 input / 500,000 output tokens, estimated cost $3.0000 (tokens × list price)");

    logs.length = 0;
    // Without the local index the second run reaches the R2 cache instead of skipping locally.
    await rm(path.join(stagingDir, ".polystella-index.json"));
    const second = await run(translator);
    expect(second.entries[0]?.outcome).toBe("cache-hit");
    expect(second.entries[0]).not.toHaveProperty("tokens");
    expect(second.entries[0]).not.toHaveProperty("estimatedCostUsd");
    expect(logs.some((line) => line.startsWith("AI usage:"))).toBe(false);
  });

  it("bills cached input tokens at the cached rate", async () => {
    const { run } = await setup({ prices: { "stub/m1": { ...PRICE, cachedInputPerMillion: 0.5 } } });
    const result = await run(makeReportingTranslator("stub/m1", { ...REPORTED, cachedInputTokens: 600_000 }));
    expect(result.entries[0]?.estimatedCostUsd).toBeCloseTo(0.4 + 0.3 + 2);
  });

  it("reports tokens without a cost, and names the model, when it has no price", async () => {
    const { run, logs } = await setup({ prices: { "other/model": PRICE } });
    const result = await run(makeReportingTranslator("stub/m1", REPORTED));
    expect(result.entries[0]).toMatchObject({ tokens: { in: 1_000_000, out: 500_000 } });
    expect(result.entries[0]).not.toHaveProperty("estimatedCostUsd");
    expect(logs.find((line) => line.startsWith("AI usage:"))).toMatch(/, no price for stub\/m1 \(left out of the estimate\)$/);
  });

  it("reports neither tokens nor cost when the provider reported no token counts", async () => {
    const { run, logs } = await setup({ prices: { "stub/m1": PRICE } });
    const result = await run(makeReportingTranslator("stub/m1", undefined));
    expect(result.entries[0]?.outcome).toBe("ai-translated");
    expect(result.entries[0]).not.toHaveProperty("tokens");
    expect(result.entries[0]).not.toHaveProperty("estimatedCostUsd");
    expect(logs).toContain("AI usage: 1 model call, 0 input / 0 output tokens, 1 without token counts");
  });

  it("keeps the tokens and cost of a failed attempt on the error entry", async () => {
    const { run } = await setup({ prices: { "stub/m1": PRICE } });
    const result = await run(makeReportingTranslator("stub/m1", REPORTED, "no segment markers here"));
    expect(result.counts.failed).toBe(1);
    expect(result.entries[0]).toMatchObject({ outcome: "error", tokens: { in: 1_000_000, out: 500_000 }, estimatedCostUsd: 3 });
  });

  it("does not count a pair's usage twice when staging fails after a successful translation", async () => {
    const { run, logs, stagingDir } = await setup({ prices: { "stub/m1": PRICE } });
    // A file where the locale directory belongs makes the staging write fail.
    await mkdir(stagingDir, { recursive: true });
    await writeFile(path.join(stagingDir, "pt-BR"), "not a directory", "utf8");

    const result = await run(makeReportingTranslator("stub/m1", REPORTED));

    expect(result.counts.failed).toBe(1);
    expect(result.entries.some((entry) => entry.outcome === "error")).toBe(true);
    const entries = result.entries.filter((entry) => entry.tokens !== undefined);
    expect(entries.reduce((sum, entry) => sum + (entry.tokens?.in ?? 0), 0)).toBe(1_000_000);
    expect(entries.reduce((sum, entry) => sum + (entry.estimatedCostUsd ?? 0), 0)).toBe(3);
    expect(computeBuildReportTotals(result.entries)).toMatchObject({ tokensIn: 1_000_000, tokensOut: 500_000, estimatedCostUsd: 3 });
    expect(logs).toContain("AI usage: 1 model call, 1,000,000 input / 500,000 output tokens, estimated cost $3.0000 (tokens × list price)");
  });

  it("sums the tokens of every retry attempt", async () => {
    const { run } = await setup({ prices: { "stub/m1": PRICE } }, 1);
    const result = await run(makeReportingTranslator("stub/m1", REPORTED, "no segment markers here"));
    expect(result.entries[0]).toMatchObject({ outcome: "error", tokens: { in: 2_000_000, out: 1_000_000 }, estimatedCostUsd: 6 });
  });

  it("with the default maxRetries, gives a failing batch three calls and fails the page", async () => {
    const { run, logs } = await setup({ prices: { "stub/m1": PRICE } }, "default");
    const result = await run(makeReportingTranslator("stub/m1", REPORTED, "no segment markers here"));
    expect(result.counts.failed).toBe(1);
    expect(result.entries[0]).toMatchObject({ outcome: "error", tokens: { in: 3_000_000, out: 1_500_000 }, estimatedCostUsd: 9 });
    expect(logs.find((line) => line.startsWith("AI usage:"))).toMatch(/^AI usage: 3 model calls,/);
  });

  it("reads the Workers AI catalog for a model without an override, and survives its failure", async () => {
    const fetchMock = vi.fn(async () => new Response("nope", { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);
    const { run, warnings } = await setup({ endpoint: undefined });
    const result = await run(makeReportingTranslator("stub/m1", REPORTED));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]).toEqual([
      expect.stringContaining("/accounts/fake/ai/models/search?search=stub%2Fm1"),
      expect.anything(),
    ]);
    expect(result.counts.failed).toBe(0);
    expect(result.entries[0]).not.toHaveProperty("estimatedCostUsd");
    expect(warnings).toEqual(["estimated cost: could not read the price of stub/m1: the Workers AI model catalog returned HTTP 500"]);
  });
});

describe("runTranslationPass — debug dry-run and live cache keys", () => {
  const TARGET_LOCALES = ["pt-BR", "ja"];
  const SOURCE_PATHS = ["docs/guide.md", "docs/widget.mdx"];
  const MDX_SOURCE = [
    "---",
    "title: Widget",
    "---",
    "",
    'export const features = [{ title: "Fast setup" }];',
    "",
    "Intro with <Badge>new</Badge> text.",
    "",
    '<Callout title="Beta notice" />',
    "",
  ].join("\n");
  const MDX_POLICY = { components: { Callout: { props: ["title"] } }, data: { "docs/**": { features: ["[].title"] } } };

  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn(() => {
      throw new Error("unexpected fetch");
    });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function makeResolved(opts: { dryRun: boolean; mdx?: Record<string, unknown>; extra?: Record<string, unknown> | undefined }) {
    const resolved = resolveOptions(
      {
        sourceDir: "./content",
        include: ["**/*.md", "**/*.mdx"],
        dryRun: opts.dryRun,
        markdown: { keys: { "docs/**": ["title"] }, mdx: opts.mdx ?? MDX_POLICY },
        ...opts.extra,
      },
      { defaultLocale: "en-US", locales: ["en-US", ...TARGET_LOCALES] },
    );
    resolved.provider = {
      kind: "workers-ai",
      accountId: "fake",
      apiToken: "fake",
      model: "stub/parity-1",
      maxTokens: 8192,
      batchInputTokenBudget: 4000,
    };
    return resolved;
  }

  function makeTranslators() {
    return new Map(TARGET_LOCALES.map((locale) => [locale, makeStubTranslator("stub/parity-1")]));
  }

  async function makeFixture() {
    return makeProjectFixture({
      files: { "content/docs/guide.md": SAMPLE_MD, "content/docs/widget.mdx": MDX_SOURCE },
    });
  }

  async function debugDryRunKeys(args: {
    rootDir: string;
    stagingDir: string;
    mdx?: Record<string, unknown>;
    extra?: Record<string, unknown> | undefined;
  }): Promise<string[]> {
    vi.stubEnv("LOG_LEVEL", "debug");
    const debug: string[] = [];
    const r2 = makeInMemoryR2();
    const translators = makeTranslators();
    const result = await runTranslationPass({
      resolved: makeResolved({ dryRun: true, ...(args.mdx !== undefined ? { mdx: args.mdx } : {}), extra: args.extra }),
      rootDir: args.rootDir,
      stagingDir: args.stagingDir,
      logger: { ...NULL_LOGGER, debug: (message) => debug.push(message) },
      polystellaVersion: "0.2.0",
      r2Override: r2.client,
      translatorOverrides: translators,
    });
    expect(result.liveRan).toBe(false);
    expect(r2.calls).toEqual({ get: 0, put: 0, list: 0, del: 0, exists: 0 });
    expect([...translators.values()].map((t) => t.calls)).toEqual([0, 0]);
    expect(fetchMock).not.toHaveBeenCalled();
    const prefix = "would check cache for ";
    return debug
      .filter((message) => message.startsWith(prefix))
      .map((message) => message.slice(prefix.length))
      .sort();
  }

  async function liveRun(args: {
    rootDir: string;
    stagingDir: string;
    mdx?: Record<string, unknown>;
    extra?: Record<string, unknown> | undefined;
    r2?: ReturnType<typeof makeInMemoryR2>;
  }) {
    const r2 = args.r2 ?? makeInMemoryR2();
    const result = await runTranslationPass({
      resolved: makeResolved({ dryRun: false, ...(args.mdx !== undefined ? { mdx: args.mdx } : {}), extra: args.extra }),
      rootDir: args.rootDir,
      stagingDir: args.stagingDir,
      logger: NULL_LOGGER,
      polystellaVersion: "0.2.0",
      r2Override: r2.client,
      translatorOverrides: makeTranslators(),
    });
    return { result, r2 };
  }

  const keysFor = (keys: string[], sourcePath: string) => keys.filter((key) => key.includes(`/${sourcePath}#`));

  it("plans the same R2 keys in a debug dry run that the live run writes, for MD and MDX", async () => {
    const fixture = await makeFixture();

    const plannedKeys = await debugDryRunKeys(fixture);
    const { result, r2 } = await liveRun(fixture);

    expect(plannedKeys).toHaveLength(SOURCE_PATHS.length * TARGET_LOCALES.length);
    expect(result.counts).toMatchObject({ miss: plannedKeys.length, failed: 0 });
    expect(result.entries.map((entry) => entry.r2Key).sort()).toEqual(plannedKeys);
    expect([...r2.store.keys()].sort()).toEqual(plannedKeys);

    const rerun = await liveRun({ ...fixture, stagingDir: path.join(fixture.rootDir, "fresh-staging"), r2 });
    expect(rerun.result.counts).toMatchObject({ hit: plannedKeys.length, miss: 0 });
    expect(rerun.result.entries.map((entry) => entry.r2Key).sort()).toEqual(plannedKeys);
  });

  it("keys MDX sources by their extraction policy in both the debug dry run and the live run", async () => {
    const fixture = await makeFixture();
    const otherPolicy = { components: { Callout: { props: [] } } };

    const plannedKeys = await debugDryRunKeys(fixture);
    const plannedOtherKeys = await debugDryRunKeys({ ...fixture, mdx: otherPolicy });
    const { r2 } = await liveRun({ ...fixture, mdx: otherPolicy });

    expect(keysFor(plannedOtherKeys, "docs/guide.md")).toEqual(keysFor(plannedKeys, "docs/guide.md"));
    expect(keysFor(plannedOtherKeys, "docs/widget.mdx")).toHaveLength(TARGET_LOCALES.length);
    for (const key of keysFor(plannedOtherKeys, "docs/widget.mdx")) {
      expect(keysFor(plannedKeys, "docs/widget.mdx")).not.toContain(key);
    }
    expect([...r2.store.keys()].sort()).toEqual(plannedOtherKeys);
  });

  it("parses each source once during a live multi-locale run", async () => {
    const fixture = await makeFixture();
    const parse = vi.spyOn(markdownAdapter, "parse");

    const { result } = await liveRun(fixture);

    expect(result.entries).toHaveLength(SOURCE_PATHS.length * TARGET_LOCALES.length);
    expect(parse.mock.calls.map(([, sourcePath]) => sourcePath).sort()).toEqual(SOURCE_PATHS);
  });

  it("gives noTranslate and override report entries the same R2 keys the debug dry run plans", async () => {
    const fixture = await makeProjectFixture({
      files: {
        "content/docs/guide.md": SAMPLE_MD,
        "content/docs/skip.md": "---\ntitle: Skip\nnoTranslate: true\n---\n\nKeep me.\n",
        "content/docs/hand.md": SAMPLE_MD.replace("Hello", "Hand"),
        "content/docs/hand-skip.md": "---\ntitle: Both\nnoTranslate: true\n---\n\nKeep me too.\n",
        "i18n/overrides/ja/docs/hand.md": "---\ntitle: Hand JA\n---\n\nTexto.\n",
        "i18n/overrides/ja/docs/hand-skip.md": "---\ntitle: Both JA\n---\n\nTexto.\n",
      },
    });

    const plannedKeys = await debugDryRunKeys(fixture);
    const { result, r2 } = await liveRun(fixture);

    const outcomeOf = (sourcePath: string, locale: string) =>
      result.entries.find((e) => e.sourcePath === sourcePath && e.locale === locale);
    expect(outcomeOf("docs/skip.md", "ja")?.outcome).toBe("skipped-no-translate");
    expect(outcomeOf("docs/skip.md", "pt-BR")?.outcome).toBe("skipped-no-translate");
    expect(outcomeOf("docs/hand.md", "ja")?.outcome).toBe("override");
    expect(outcomeOf("docs/hand.md", "pt-BR")?.outcome).toBe("ai-translated");
    expect(outcomeOf("docs/hand-skip.md", "ja")?.outcome).toBe("override");
    expect(outcomeOf("docs/hand-skip.md", "pt-BR")?.outcome).toBe("skipped-no-translate");

    expect(plannedKeys).toHaveLength(4 * TARGET_LOCALES.length);
    expect(result.entries.map((entry) => entry.r2Key).sort()).toEqual(plannedKeys);
    for (const entry of result.entries) expect(entry.r2Key).toContain(entry.sourceHash);
    // Only AI output is cached; skipped and override pairs report a key but never write it.
    expect([...r2.store.keys()].sort()).toEqual(
      result.entries
        .filter((entry) => entry.outcome === "ai-translated")
        .map((entry) => entry.r2Key)
        .sort(),
    );
  });

  it("reads selected hash values once per source in a live multi-locale run", async () => {
    const fixture = await makeFixture();
    const selectedValues = vi.spyOn(markdownAdapter, "selectedValuesForHash");

    const { result } = await liveRun(fixture);

    expect(result.entries).toHaveLength(SOURCE_PATHS.length * TARGET_LOCALES.length);
    expect(selectedValues).toHaveBeenCalledTimes(SOURCE_PATHS.length);
  });

  it("normalizes MDX rules once per MDX source for both extraction and the policy hash", async () => {
    const fixture = await makeFixture();
    const normalize = vi.spyOn(mdxRules, "normalizeMdxRulesForSource");

    await liveRun(fixture);

    expect(normalize.mock.calls.map(([, sourcePath]) => sourcePath)).toEqual(["docs/widget.mdx"]);
  });

  it("plans the same R2 keys in a debug dry run and the live run for JSON and YAML sources", async () => {
    const fixture = await makeProjectFixture({
      files: {
        "content/docs/data.json": '{"label":"Hello","other":"Untouched"}\n',
        "content/docs/data.yaml": "label: Hello\nother: Untouched\n",
      },
    });
    const extra = {
      include: ["**/*.json", "**/*.yaml"],
      json: { keys: { "docs/**": ["label"] } },
      yaml: { keys: { "docs/**": ["label"] } },
    };

    const plannedKeys = await debugDryRunKeys({ ...fixture, extra });
    const { result, r2 } = await liveRun({ ...fixture, extra });

    expect(plannedKeys).toHaveLength(2 * TARGET_LOCALES.length);
    expect(result.counts).toMatchObject({ miss: plannedKeys.length, failed: 0 });
    expect(result.entries.map((entry) => entry.r2Key).sort()).toEqual(plannedKeys);
    expect([...r2.store.keys()].sort()).toEqual(plannedKeys);
  });

  it("keeps a default dry run quiet: no key trace, no parsing, no provider or storage calls", async () => {
    vi.stubEnv("LOG_LEVEL", undefined);
    const fixture = await makeFixture();
    const parse = vi.spyOn(markdownAdapter, "parse");
    const r2 = makeInMemoryR2();
    const translators = makeTranslators();
    const info: string[] = [];
    const debug: string[] = [];

    const result = await runTranslationPass({
      resolved: makeResolved({ dryRun: true }),
      ...fixture,
      logger: { ...NULL_LOGGER, info: (message) => info.push(message), debug: (message) => debug.push(message) },
      polystellaVersion: "0.2.0",
      r2Override: r2.client,
      translatorOverrides: translators,
    });

    expect(result).toMatchObject({ liveRan: false, entries: [] });
    expect(info).toContain("dry-run: 4 R2 keys across 2 source files × 2 locales");
    expect(debug.filter((message) => message.startsWith("would check cache for "))).toEqual([]);
    expect(parse).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(r2.calls).toEqual({ get: 0, put: 0, list: 0, del: 0, exists: 0 });
    expect([...translators.values()].map((t) => t.calls)).toEqual([0, 0]);
  });
});

describe("runTranslationPass — per-format adapter settings", () => {
  // Every file carries all four text fields and all three URL fields; each format's settings
  // pick a different subset, so a format reading another format's settings shows up.
  const FORMAT_FILES: Record<string, string> = {
    "content/docs/page.md": "---\nt1: Md\nt2: Md\nt3: Md\nt4: Md\na: /a\nb: /b\nc: /c\n---\n\nBody.\n",
    "content/docs/page.mdx": "---\nt1: Mdx\nt2: Mdx\nt3: Mdx\nt4: Mdx\na: /a\nb: /b\nc: /c\n---\n\nBody.\n",
    "content/docs/data.toml": 't1 = "Toml"\nt2 = "Toml"\nt3 = "Toml"\nt4 = "Toml"\na = "/a"\nb = "/b"\nc = "/c"\n',
    "content/docs/data.json": '{"t1":"Json","t2":"Json","t3":"Json","t4":"Json","a":"/a","b":"/b","c":"/c"}\n',
    "content/docs/data.yaml": "t1: Yaml\nt2: Yaml\nt3: Yaml\nt4: Yaml\na: /a\nb: /b\nc: /c\n",
    "content/docs/data.yml": "t1: Yml\nt2: Yml\nt3: Yml\nt4: Yml\na: /a\nb: /b\nc: /c\n",
  };
  const settings = (key: string, urls: string[]) => ({ keys: { "docs/**": [key] }, urls: { "docs/**": urls } });
  const FORMAT_SETTINGS = {
    markdown: settings("t1", ["a"]),
    toml: settings("t2", ["b"]),
    json: settings("t3", ["c"]),
    yaml: settings("t4", ["a", "b"]),
  };

  const fieldsOf = (body: string) => ({
    translated: ["t1", "t2", "t3", "t4"].filter((key) => new RegExp(`${key}["']?\\s*[:=]\\s*["']?TR:`).test(body)),
    prefixed: ["a", "b", "c"].filter((key) => new RegExp(`\\b${key}["']?\\s*[:=]\\s*["']?/pt-BR/${key}`).test(body)),
  });

  function makeResolved(options: Record<string, unknown>) {
    const resolved = resolveOptions({ sourceDir: "./content", ...options }, { defaultLocale: "en-US", locales: ["en-US", "pt-BR"] });
    resolved.provider = {
      kind: "workers-ai",
      accountId: "fake",
      apiToken: "fake",
      model: "stub/formats-1",
      maxTokens: 8192,
      batchInputTokenBudget: 4000,
    };
    return resolved;
  }

  async function run(resolved: ReturnType<typeof makeResolved>, files: Record<string, string>) {
    const { rootDir, stagingDir } = await makeProjectFixture({ files });
    await runTranslationPass({
      resolved,
      rootDir,
      stagingDir,
      logger: NULL_LOGGER,
      polystellaVersion: "0.2.0",
      r2Override: makeInMemoryR2().client,
      translatorOverrides: new Map([["pt-BR", makeStubTranslator("stub/formats-1")]]),
    });
    return (relativePath: string) => readFile(path.join(stagingDir, "pt-BR", relativePath), "utf8");
  }

  it("applies each format's own keys and URLs, across md, mdx, toml, json, yaml and yml files", async () => {
    const staged = await run(makeResolved({ include: ["**/*"], ...FORMAT_SETTINGS }), FORMAT_FILES);

    expect(fieldsOf(await staged("docs/page.md"))).toEqual({ translated: ["t1"], prefixed: ["a"] });
    expect(fieldsOf(await staged("docs/page.mdx"))).toEqual({ translated: ["t1"], prefixed: ["a"] });
    expect(fieldsOf(await staged("docs/data.toml"))).toEqual({ translated: ["t2"], prefixed: ["b"] });
    expect(fieldsOf(await staged("docs/data.json"))).toEqual({ translated: ["t3"], prefixed: ["c"] });
    expect(fieldsOf(await staged("docs/data.yaml"))).toEqual({ translated: ["t4"], prefixed: ["a", "b"] });
    expect(fieldsOf(await staged("docs/data.yml"))).toEqual({ translated: ["t4"], prefixed: ["a", "b"] });
  });

  it("leaves formats without their own settings untouched", async () => {
    const staged = await run(makeResolved({ include: ["**/*"], yaml: FORMAT_SETTINGS.yaml }), FORMAT_FILES);

    expect(fieldsOf(await staged("docs/data.yml"))).toEqual({ translated: ["t4"], prefixed: ["a", "b"] });
    for (const file of ["data.toml", "data.json"]) {
      await expect(staged(`docs/${file}`), file).rejects.toMatchObject({ code: "ENOENT" });
    }
    for (const file of ["page.md", "page.mdx"]) {
      expect(fieldsOf(await staged(`docs/${file}`)), file).toEqual({ translated: [], prefixed: [] });
    }
  });

  describe("with scoped adapter lookups", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    function lookUpAdapters(adaptersByExtension: Record<string, ReturnType<typeof registry.getAdapter>>) {
      const realGetAdapter = registry.getAdapter;
      vi.spyOn(registry, "getAdapter").mockImplementation((extension) => adaptersByExtension[extension] ?? realGetAdapter(extension));
    }

    it("gives adapters with an unknown extension empty keys and URLs, and no document context", async () => {
      const seen: { keys: unknown[]; context: unknown[]; urls: unknown[] } = { keys: [], context: [], urls: [] };
      const unknownAdapter: typeof markdownAdapter = {
        ...markdownAdapter,
        extensions: [".formats-unknown"],
        extractSegments(parsed, source, options) {
          seen.keys.push(options.translatableKeys);
          return markdownAdapter.extractSegments(parsed, source, options);
        },
        documentContext(parsed, options) {
          seen.context.push(options.contextKeys);
          return markdownAdapter.documentContext?.(parsed, options);
        },
        rewriteUrls(bytes, options) {
          seen.urls.push(options.paths);
          return bytes;
        },
      };
      lookUpAdapters({ ".formats-unknown": unknownAdapter });

      await run(
        makeResolved({
          include: ["**/*.formats-unknown"],
          markdown: { ...FORMAT_SETTINGS.markdown, contextKeys: { "docs/**": ["t1"] } },
        }),
        { "content/docs/page.formats-unknown": FORMAT_FILES["content/docs/page.md"] as string },
      );

      expect(seen.keys).toEqual([{}]);
      expect(seen.context).toEqual([{}]);
      expect(seen.urls).toEqual([]);
    });

    it("passes context keys to markdown only", async () => {
      const seen: { format: string; contextKeys: Record<string, string[]> }[] = [];
      const probe = (format: string) => (_parsed: unknown, options: { contextKeys: Record<string, string[]> }) => {
        seen.push({ format, contextKeys: options.contextKeys });
        return undefined;
      };
      // The built-in JSON adapter has no documentContext; this copy adds a probe so a leak of markdown's keys would show.
      lookUpAdapters({
        ".md": { ...markdownAdapter, documentContext: probe("markdown") },
        ".mdx": { ...markdownAdapter, documentContext: probe("markdown") },
        ".json": { ...jsonAdapter, documentContext: probe("json") },
      });

      await run(
        makeResolved({
          include: ["**/*"],
          markdown: { ...FORMAT_SETTINGS.markdown, contextKeys: { "docs/**": ["t1"] } },
          json: FORMAT_SETTINGS.json,
        }),
        FORMAT_FILES,
      );

      expect(seen.sort((a, b) => a.format.localeCompare(b.format))).toEqual([
        { format: "json", contextKeys: {} },
        { format: "markdown", contextKeys: { "docs/**": ["t1"] } },
        { format: "markdown", contextKeys: { "docs/**": ["t1"] } },
      ]);
    });
  });
});

describe("runTranslationPass — inflection rules from a glossary bundle", () => {
  const CHILDREN_MD = ["---", "title: Hello", "---", "", "Children play outside.", ""].join("\n");
  const bundle = {
    project: "blog",
    source: "docs",
    release: 3,
    locales: {
      "pt-BR": { version: "2", preferredTranslations: { child: { translation: "criança", ignoreCase: true, inflections: true } } },
    },
    inflectionRules: { en: { words: [["child", "children"]] } },
  };
  const i18n = { defaultLocale: "en-US", locales: ["en-US", "pt-BR"] };

  async function translate(hostRules: object | undefined, served: object = bundle, source = CHILDREN_MD, reply = "traduzido") {
    const { rootDir, stagingDir } = await makeProjectFixture({ files: { "content/publications/kids.md": source } });
    const systemPrompts: string[] = [];
    const translator = {
      modelId: "stub/rules",
      async translate(systemPrompt: string, userPrompt: string) {
        systemPrompts.push(systemPrompt);
        return [...userPrompt.matchAll(/^@@([^@\n]+?)@@$/gm)].map((m) => `@@${m[1]}@@\n${reply}`).join("\n\n");
      },
    } as Translator;
    const warnings: string[] = [];
    const logger: Logger = { ...NULL_LOGGER, warn: (message) => warnings.push(message) };
    vi.stubGlobal("fetch", async () => Response.json(served));
    const resolved = resolveOptions(
      {
        sourceDir: "./content",
        include: ["**/*.md"],
        glossary: { bundle: { url: "https://example.com/blog/docs.json" }, ...(hostRules ? { inflectionRules: hostRules } : {}) },
      },
      i18n,
    );
    resolved.provider = {
      kind: "workers-ai",
      accountId: "fake",
      apiToken: "fake",
      model: "stub/rules",
      maxTokens: 8192,
      batchInputTokenBudget: 4000,
    };
    await runTranslationPass({
      resolved,
      rootDir,
      stagingDir,
      logger,
      polystellaVersion: "0.2.0",
      r2Override: makeInMemoryR2().client,
      translatorOverrides: new Map([["pt-BR", translator]]),
    });
    return {
      prompt: systemPrompts.join("\n"),
      warnings: warnings.filter((w) => w.includes("inflectionRules")),
      glossaryWarnings: warnings.filter((w) => w.includes("criança")),
    };
  }

  it("matches terms with the bundle's rules", async () => {
    expect((await translate(undefined)).prompt).toContain("criança");
    const { inflectionRules: _rules, ...withoutRules } = bundle;
    expect((await translate(undefined, withoutRules)).prompt).not.toContain("criança");
  });

  it("lets a site list replace the bundle's, with one warning", async () => {
    const replaced = await translate({ en: { words: [["mouse", "mice"]] } });
    expect(replaced.prompt).not.toContain("criança");
    expect(replaced.warnings).toEqual([`glossary.inflectionRules replaces the glossary bundle's words for "en"`]);
  });

  it("keeps the bundle's list, without a warning, when the site sets another list", async () => {
    const both = await translate({ en: { suffixes: [["", "s"]] } });
    expect(both.prompt).toContain("criança");
    expect(both.warnings).toEqual([]);
  });

  it("recognises an inflected rendering with the bundle's target-language rules", async () => {
    const source = ["---", "title: Hello", "---", "", "The child plays.", ""].join("\n");
    const withTarget = { ...bundle, inflectionRules: { pt: { words: [["criança", "crianças"]] } } };
    expect((await translate(undefined, withTarget, source, "As crianças brincam.")).glossaryWarnings).toEqual([]);
    expect((await translate(undefined, bundle, source, "As crianças brincam.")).glossaryWarnings).not.toEqual([]);
    expect((await translate({ pt: { words: [] } }, withTarget, source, "As crianças brincam.")).glossaryWarnings).not.toEqual([]);
  });

  it("leaves cache keys and glossary hashes unchanged by the bundle's rules", async () => {
    const { rootDir, stagingDir } = await makeProjectFixture({ files: { "content/publications/kids.md": CHILDREN_MD } });
    async function planned(served: object) {
      const lines: string[] = [];
      vi.stubEnv("LOG_LEVEL", "debug");
      vi.stubGlobal("fetch", async () => Response.json(served));
      const resolved = resolveOptions(
        {
          sourceDir: "./content",
          include: ["**/*.md"],
          dryRun: true,
          glossary: { bundle: { url: "https://example.com/blog/docs.json" } },
          provider: { kind: "workers-ai", accountId: "fake", apiToken: "fake", model: "@cf/model" },
        },
        i18n,
      );
      const logger: Logger = { ...NULL_LOGGER, debug: (message) => lines.push(message) };
      const result = await runTranslationPass({ resolved, rootDir, stagingDir, logger, polystellaVersion: "0.2.0" });
      return { keys: lines.filter((line) => line.startsWith("would check cache for ")), hashes: result.glossaryHashByLocale };
    }
    const { inflectionRules: _rules, ...withoutRules } = bundle;
    const withRules = await planned(bundle);
    expect(withRules.keys).toHaveLength(1);
    expect(withRules).toEqual(await planned(withoutRules));
  });
});
