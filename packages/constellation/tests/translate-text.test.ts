import { getEventListeners } from "node:events";

import { parseGlossaryBundle } from "@cloudflare/polystella-core";
import { createWorkersAIBindingTranslator, createWorkersAIHttpTranslator } from "@cloudflare/polystella-core/providers";
import { describe, expect, it, vi } from "vitest";

import { buildBundle, buildDefaultLocales } from "../src/index.js";
import { sqlite } from "../src/node/index.js";
import { createConstellation, memorySnapshots } from "../src/server/index.js";
import { meteredTranslator } from "../src/translation/calls.js";
import { createGate } from "../src/translation/gate.js";
import { markdownCost } from "../src/translation/markdown-size.js";
import { joinParagraphs, splitParagraphs } from "../src/translation/text.js";
import { GLOBAL, WORLD_LOCALES, at, dnt, inflection, project, rule, term, workspace } from "./fixtures.js";
import { conforming } from "./scenarios/conforming.js";
import { defineTranslateTextScenario } from "./scenarios/translate-text.js";
import { translationApp } from "./translate-app.js";

// tests/workerd/translate-text.test.ts runs the same scenario on the built package with D1 and R2.
defineTranslateTextScenario(
  { createConstellation: conforming(createConstellation), storage: () => ({ db: sqlite(), snapshots: memorySnapshots() }) },
  "on Node",
);

describe("a release's default locales", () => {
  const FRENCH = { id: "guides", name: "Guides", sourceLocale: "fr-FR" };
  const ws = workspace({
    projects: { blog: project("blog", ["de-DE"], { sourceLocale: "en-GB", sources: [{ id: "default", name: "Default" }, FRENCH] }) },
    rules: [rule("tone", "tone", GLOBAL, "Be brief."), rule("spelling", "spelling", at("shared", "en-GB"), "Use British spelling.")],
    dnt: [dnt("chat", GLOBAL, "Chat", { inflections: true })],
    terms: [term("en", at("shared", "en-GB"), "Chat", "Natter")],
    inflections: [inflection("en", { words: [["child", "children"]] }), inflection("de", { words: [["kind", "kinder"]] })],
  });

  it("hold the project's and the source's own, readable as a bundle, without preferred translations", () => {
    const stored = JSON.parse(JSON.stringify(buildDefaultLocales(ws, "blog", "guides", 4))) as Record<string, unknown>;
    const parsed = parseGlossaryBundle(stored, "test");
    expect(stored.sourceLocale).toBe("fr-FR");
    expect(parsed.release).toBe(4);
    expect(Object.keys(parsed.locales)).toEqual(["en-GB", "fr-FR"]);
    expect(parsed.locales["en-GB"]).toMatchObject({
      doNotTranslate: [{ term: "Chat", inflections: true }],
      preferredTranslations: {},
      styleRules: [{ instruction: "Be brief." }, { instruction: "Use British spelling." }],
    });
    expect(parsed.locales["fr-FR"]?.styleRules).toHaveLength(1);
    expect(parsed.inflectionRules).toEqual({ en: { words: [["child", "children"]] } });
    expect(Object.keys(buildBundle(ws, [], "blog", "guides", 4).locales)).toEqual(["de-DE"]);
  });

  it("leave out a locale the bundle already has", () => {
    const own = { ...ws, projects: { blog: project("blog", ["de-DE", "en-GB"], { sourceLocale: "en-GB" }) } };
    expect(buildDefaultLocales(own, "blog", "default", 1)).toMatchObject({ sourceLocale: "en-GB", locales: {} });
  });
});

describe("paragraphs", () => {
  it.each([
    ["one", ["one"]],
    ["a\nb", ["a\nb"]],
    ["a\n\nb", ["a", "b"]],
    ["\n\n a \n\t\n\n b\u00a0\r\n\r\nc\r\rd\n", ["a", "b", "c", "d"]],
    ["a\r\nb\n \nc", ["a\r\nb", "c"]],
  ])("splits %j and puts it back together", (text, expected) => {
    const split = splitParagraphs(text);
    expect(split.paragraphs).toEqual(expected);
    expect(joinParagraphs(split)).toBe(text);
  });

  it("reads a long run of spaces in one go", () => {
    const text = `a${" ".repeat(500_000)}b`;
    expect(splitParagraphs(text).paragraphs).toEqual([text]);
  });
});

describe("a provider call", () => {
  it("leaves nothing behind on the request's signal, whether it answers or fails", async () => {
    const { signal } = new AbortController();
    const scope = { enter: createGate(1), lastCallAt: Infinity, calls: [], refused: new Map<string, Error>() };
    const translate = (prompt: string) => (prompt === "fail" ? Promise.reject(new Error("down")) : Promise.resolve("Bonjour"));
    const translator = meteredTranslator({ modelId: "m", translate }, "m", scope);
    await expect(translator.translate("", "", signal)).resolves.toBe("Bonjour");
    await expect(translator.translate("fail", "", signal)).rejects.toThrow("down");
    expect(getEventListeners(signal, "abort")).toEqual([]);
  });

  it("counts the Workers AI binding's own code for a rate limit as a 429, so the others wait", async () => {
    const outcomes: unknown[] = [];
    const enter = async () => (outcome?: unknown) => void outcomes.push(outcome);
    const scope = { enter, lastCallAt: Infinity, calls: [] as { error?: string | undefined; modelId: string }[], refused: new Map() };
    const messages = ["3021: Rate limited", "3036: Allowance used up", "3040: Capacity temporarily exceeded", "5004: Invalid data"];
    for (const message of [...messages, "Error 3021: x"]) {
      const run = () => Promise.reject(new Error(message));
      const translator = meteredTranslator(createWorkersAIBindingTranslator({ modelId: "m", maxTokens: 256, run }), "m", scope);
      await expect(translator.translate("", "")).rejects.toThrow();
    }
    expect(outcomes).toEqual(["rate limited", "rate limited", "rate limited", undefined, undefined]);
    expect(scope.calls.map(({ error }) => error)).toEqual(["http_429", "http_429", "http_429", "other", "other"]);
  });

  it("names a provider's HTTP error by its status, and waits only after a 429", async () => {
    const busy = { errors: [{ code: 3040, message: "Capacity temporarily exceeded" }] };
    const frame = `data: ${JSON.stringify(busy)}\n\n`;
    const cases: [answer: () => Promise<Response>, error: string][] = [
      [async () => Response.json(busy, { status: 429, headers: { "Retry-After": "7" } }), "http_429"],
      [async () => Response.json(busy, { status: 503 }), "http_503"],
      [async () => Response.json({}, { status: 401 }), "http_401"],
      // Reported inside a reply, which has its place and may have cost something.
      [async () => Response.json({ success: false, ...busy }), "other"],
      [async () => new Response(frame, { headers: { "Content-Type": "text/event-stream" } }), "other"],
      [() => Promise.reject(new TypeError("fetch failed")), "other"],
    ];
    for (const [fetchImpl, expected] of cases) {
      const outcomes: unknown[] = [];
      const enter = async () => (outcome?: unknown) => void outcomes.push(outcome);
      const scope = { enter, lastCallAt: Infinity, calls: [] as { error?: string | undefined; modelId: string }[], refused: new Map() };
      const settings = { modelId: "@cf/zai-org/glm-5", maxTokens: 256, accountId: "a", apiToken: "t", fetchImpl };
      await expect(meteredTranslator(createWorkersAIHttpTranslator(settings), "m", scope).translate("", "")).rejects.toThrow();
      expect(scope.calls.map(({ error }) => error)).toEqual([expected]);
      expect(outcomes).toEqual([expected === "http_429" ? "rate limited" : undefined]);
    }
  });
});

describe("the gate", () => {
  it("lets the next one in when a place frees up, in order, and forgets those who stopped waiting", async () => {
    const enter = createGate(1);
    const order: string[] = [];
    const leave = await enter();
    const gaveUp = new AbortController();
    const second = enter(gaveUp.signal).then(() => order.push("second"));
    const third = enter().then((done) => {
      order.push("third");
      done();
    });
    gaveUp.abort(new Error("left"));
    await expect(second).rejects.toThrow("left");
    expect(order).toEqual([]);
    leave();
    await third;
    expect(order).toEqual(["third"]);
    // The place came back, so the gate isn't stuck.
    (await enter())();
    await expect(enter(gaveUp.signal)).rejects.toThrow("left");
  });

  it("lets the lowest rank at that moment in first, and equal ranks in the order they came", async () => {
    const enter = createGate(1);
    const leave = await enter();
    const order: string[] = [];
    const ranks: Record<string, number> = { c: 2, a: 0, b: 1, d: 2, e: 0 };
    const all = Object.keys(ranks).map(async (name) => {
      const done = await enter(undefined, () => ranks[name] ?? 0);
      order.push(name);
      done();
    });
    ranks.b = 3;
    leave();
    await Promise.all(all);
    expect(order).toEqual(["a", "e", "c", "d", "b"]);
  });

  it("waits after a rate limit, twice as long each time until a reply comes, and never past the last call", async () => {
    vi.useFakeTimers({ now: 0 });
    vi.spyOn(Math, "random").mockReturnValue(0);
    try {
      const enter = createGate(2, 9_000);
      /** Two calls at once, and when they got in. */
      const round = async (outcome: "answered" | "rate limited") => {
        const places = Promise.all([enter(), enter()]);
        if (vi.getTimerCount() > 0) await vi.advanceTimersToNextTimerAsync();
        for (const leave of await places) leave(outcome);
        return Date.now();
      };
      // Both of a round meet the same limit, which counts once.
      expect(await round("rate limited")).toBe(0);
      expect(await round("rate limited")).toBe(1000);
      expect(await round("rate limited")).toBe(3000);
      expect(await round("answered")).toBe(7000);
      expect(await round("rate limited")).toBe(7000);
      expect(await round("rate limited")).toBe(8000);
      expect(await round("rate limited")).toBe(9000);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it("doesn't take a good reply to a call from before the rate limit for the end of it", async () => {
    vi.useFakeTimers({ now: 0 });
    vi.spyOn(Math, "random").mockReturnValue(0);
    try {
      const enter = createGate(2);
      const [limited, slow] = await Promise.all([enter(), enter()]);
      limited("rate limited");
      slow("answered");
      for (const at of [1000, 3000]) {
        const next = enter();
        await vi.advanceTimersToNextTimerAsync();
        (await next)("rate limited");
        expect(Date.now()).toBe(at);
      }
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it("keeps every place when someone aborts just as one frees up, in either order", async () => {
    const state = (promise: Promise<unknown>) =>
      Promise.race([promise.then(() => "in"), new Promise((done) => setTimeout(done, 5, "waiting"))]);
    const enter = createGate(1);
    const leave = await enter();
    const late = new AbortController();
    const admitted = enter(late.signal);
    // The place goes to the waiter first, so the abort comes too late to take it back.
    leave();
    late.abort(new Error("late"));
    const held = await admitted;
    const next = enter();
    expect(await state(next)).toBe("waiting");
    held();
    (await next)();

    const hold = await enter();
    const early = new AbortController();
    const left = enter(early.signal);
    early.abort(new Error("early"));
    hold();
    await expect(left).rejects.toThrow("early");
    // Exactly one place is free, not none and not two.
    const only = await enter();
    expect(await state(enter())).toBe("waiting");
    only();
  });
});

describe("a Markdown page that takes most of the reading budget", () => {
  const sentence = (i: number) =>
    `Open the **basket** and [choose a size](/sizes/${i}) before you [pay now](https://example.com/pay/${i}), then check *your* order in the [account page](/account) once more. `;
  const paragraph = (characters: number) => {
    let text = "";
    for (let i = 0; text.length < characters; i++) text += sentence(i);
    return text.trim();
  };
  const section = (i: number) =>
    [
      `## Section ${i}`,
      paragraph(350),
      `- item [link](/a/${i}) with *emphasis*\n- another item with \`code\`\n- third item`,
      `> A quote with **bold** text and a [link](/q/${i}).`,
      "| Name | Use |\n| --- | --- |\n| `a[0]` | [Read](https://example.com/a) *this* |\n| b | c |",
      "```js\nconst a = [1, 2];\n```",
      paragraph(700),
    ].join("\n\n");
  const PAGES: Record<string, { page: (size: number) => string; most: number }> = {
    "a few long paragraphs": { page: (size) => Array.from({ length: 4 }, () => paragraph(size * 200)).join("\n\n"), most: 500 },
    "a mixed page": { page: (size) => Array.from({ length: size }, (_, i) => section(i)).join("\n\n"), most: 200 },
  };

  /** The biggest page that uses less than `share` of the budget for `locales`: the one that the checks before any call let through. */
  function pageUsing(share: number, kind: string, locales: number): string {
    const { page, most } = PAGES[kind] ?? { page: () => "", most: 0 };
    let [low, high] = [1, most];
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (markdownCost(page(middle), "markdown") * (locales + 1) < share) low = middle;
      else high = middle - 1;
    }
    return page(low);
  }

  /** A text longer by `factor`, with every placeholder, link address and code as it was. */
  const longer = (text: string, factor: number) =>
    text
      .split(/(\{\{ps_\d+\}\}|\]\([^)]*\)|`[^`]*`)/)
      .map((part, i) =>
        i % 2 === 1 ? part : part.replace(/[A-Za-z]{3,}/g, (word) => word + word.slice(0, Math.ceil(word.length * (factor - 1)))),
      )
      .join("");

  it.each([
    ...["a few long paragraphs", "a mixed page"].flatMap((kind) => [1, 4, 29].map((count) => [kind, count, 1] as const)),
    // What an ordinary page uses at most.
    ...["a few long paragraphs", "a mixed page"].map((kind) => [kind, 29, 0.59] as const),
  ])(
    "finishes every locale of %s into %i locales at %d of the budget, with translations 1.7 times as long and each text asked for twice",
    { timeout: 60_000 },
    async (kind, count, share) => {
      const locales = WORLD_LOCALES.slice(0, count);
      const content = pageUsing(share, kind, count);
      expect(markdownCost(content, "markdown") * (count + 1)).toBeLessThan(share);
      const asked = new Set<string>();
      const { translate } = await translationApp(
        locales,
        () => ({
          modelId: "alpha",
          // The first reply to each text has an HTML tag that the source lacks, and the second is right.
          async translate(system, prompt) {
            const target = /^Translate from .* \(([\w-]+)\)\.$/m.exec(system)?.[1] ?? "?";
            const parts = prompt.split(/^@@([^@\n]+)@@$/m).slice(1);
            return parts
              .flatMap((part, i) => {
                if (i % 2 === 1) return [];
                const first = !asked.has(`${target}:${part}`);
                asked.add(`${target}:${part}`);
                const words = longer((parts[i + 1] ?? "").trim(), 1.7);
                return [`@@${part}@@\n${first ? `${words} <b>x</b>` : words}\n`];
              })
              .join("\n");
          },
        }),
        { translationLimits: { documentBytes: 1e9, inputTokens: 1e9, texts: 1e6, translations: 1e6 } },
      );
      const response = await translate({ content, format: "markdown", targetLocales: locales });
      const { results } = (await response.json()) as { results: Record<string, { status: string; errors: { code: string }[] }> };
      const outcome = (tag: string) => [results[tag]?.status, ...new Set(results[tag]?.errors.map(({ code }) => code))].join(" ");
      expect(Object.fromEntries(locales.map((tag) => [tag, outcome(tag)]))).toEqual(
        Object.fromEntries(locales.map((tag) => [tag, "success"])),
      );
    },
  );
});
