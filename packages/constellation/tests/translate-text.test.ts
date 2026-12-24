import { getEventListeners } from "node:events";

import { parseGlossaryBundle } from "@cloudflare/polystella-core";
import { describe, expect, it, vi } from "vitest";

import { buildBundle, buildDefaultLocales } from "../src/index.js";
import { sqlite } from "../src/node/index.js";
import { createConstellation, memorySnapshots } from "../src/server/index.js";
import { meteredTranslator } from "../src/translation/calls.js";
import { createGate } from "../src/translation/gate.js";
import { joinParagraphs, splitParagraphs } from "../src/translation/text.js";
import { GLOBAL, at, dnt, inflection, project, rule, term, workspace } from "./fixtures.js";
import { defineTranslateTextScenario } from "./scenarios/translate-text.js";

// tests/workerd/translate-text.test.ts runs the same scenario on the built package with D1 and R2.
defineTranslateTextScenario({ createConstellation, storage: () => ({ db: sqlite(), snapshots: memorySnapshots() }) }, "on Node");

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
