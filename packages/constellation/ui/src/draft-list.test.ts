import { describe, expect, it, vi } from "vitest";
import type { DraftList, Headline } from "../../src/server/drafts.js";
import { GLOBAL } from "../../tests/fixtures.js";
import { type Loaded, listLoader, loadHeadlines } from "./draft-list";

const listOf = (...versions: string[]): DraftList => ({
  layers: [{ scope: GLOBAL, by: ["a"], drafts: versions.map((v, i) => [`rule:${i}`, v]), conflicts: [] }],
});
const headline = (ref: string, version: string): Headline => ({ ref, version, kind: "New rule", title: ref, by: "a", at: "1" });

/** A server whose answers the test gives, in any order. */
function server() {
  const asked: { path: string; body?: object | undefined; signal?: AbortSignal | undefined }[] = [];
  const answers: ((answer: unknown) => void)[] = [];
  const ask = <T>(path: string, body?: object, signal?: AbortSignal): Promise<T> => {
    asked.push({ path, body, signal });
    return new Promise<T>((resolve, reject) => answers.push((a) => (a instanceof Error ? reject(a) : resolve(a as T))));
  };
  return { ask, asked, answer: (i: number, answer: unknown) => answers[i]?.(answer) };
}

describe("loading the list", () => {
  function setup() {
    const { ask, asked, answer } = server();
    const shown: Loaded[] = [];
    return { asked, answer, shown, load: listLoader(ask, (l) => shown.push(l)) };
  }

  it("shows the list, and keeps the same object while it says the same", async () => {
    const { asked, answer, shown, load } = setup();
    const first = load();
    answer(0, listOf("v1"));
    const list = await first;
    expect(list).toEqual(listOf("v1"));
    const second = load();
    answer(1, listOf("v1"));
    expect(await second).toBe(list);
    const third = load();
    answer(2, listOf("v2"));
    expect(await third).toEqual(listOf("v2"));
    expect([shown.length, shown[1]?.list === list, shown[2]?.list === list]).toEqual([3, true, false]);
    expect(asked[0]).toEqual({ path: "/api/drafts", body: undefined, signal: undefined });
  });

  it("drops an answer or an error that comes after a newer list, and resolves to the newer one", async () => {
    const { answer, shown, load } = setup();
    const [a, b, c] = [load(), load(), load()];
    answer(2, listOf("v3"));
    await c;
    answer(0, listOf("v1"));
    answer(1, new Error("Too late"));
    expect(await Promise.all([a, b])).toEqual([listOf("v3"), listOf("v3")]);
    expect(shown).toEqual([{ list: listOf("v3"), error: null }]);
  });

  it("drops a list that comes after a newer error, and keeps the error", async () => {
    const { answer, shown, load } = setup();
    const [older, newer] = [load(), load()];
    answer(1, new Error("Offline"));
    expect(await newer).toBeNull();
    answer(0, listOf("v1"));
    expect(await older).toBeNull();
    expect(shown).toEqual([{ list: null, error: "Offline" }]);
  });

  it("keeps the last list beside an error, and drops the error with the next answer", async () => {
    const { answer, shown, load } = setup();
    const failed = load();
    answer(0, new Error("Offline"));
    expect(await failed).toBeNull();
    const loaded = load();
    answer(1, listOf("v1"));
    await loaded;
    const again = load();
    answer(2, new Error("Offline"));
    expect(await again).toBeNull();
    expect(shown).toEqual([
      { list: null, error: "Offline" },
      { list: listOf("v1"), error: null },
      { list: listOf("v1"), error: "Offline" },
    ]);
  });
});

describe("loading headlines", () => {
  const drafts = (n: number) => Array.from({ length: n }, (_, i) => [`rule:${i}`, "v1"] as const);
  const signal = () => new AbortController().signal;

  it("asks for 100 at a time, and only for those that are missing or out of date", async () => {
    const known = new Map([
      ["rule:0", headline("rule:0", "v1")],
      ["rule:1", headline("rule:1", "v0")],
    ]);
    const bodies: string[][] = [];
    const added = vi.fn();
    const ask = <T>(_path: string, body?: object): Promise<T> => {
      const { refs } = body as { refs: string[] };
      bodies.push(refs);
      return Promise.resolve({ headlines: refs.map((ref) => headline(ref, "v1")) } as T);
    };
    expect(await loadHeadlines(ask, drafts(202), known, added, signal())).toBe(true);
    expect(bodies.map((refs) => [refs.length, refs[0]])).toEqual([
      [100, "rule:1"],
      [100, "rule:101"],
      [1, "rule:201"],
    ]);
    expect(added).toHaveBeenCalledTimes(3);
    bodies.length = 0;
    const all = new Map(drafts(3).map(([ref]) => [ref, headline(ref, "v1")]));
    expect([await loadHeadlines(ask, drafts(3), all, added, signal()), bodies]).toEqual([true, []]);
  });

  it.each([
    ["gone", [headline("rule:0", "v1")]],
    ["newer", [headline("rule:0", "v1"), headline("rule:1", "v2")]],
  ])("says that the list is behind when a draft is %s", async (_what, headlines) => {
    const { ask, answer } = server();
    const added = vi.fn();
    const loading = loadHeadlines(ask, drafts(2), new Map(), added, signal());
    answer(0, { headlines });
    expect(await loading).toBe(false);
    expect(added).toHaveBeenCalledWith(headlines);
  });

  it("says that the list is behind when only an earlier page is", async () => {
    const ask = <T>(_path: string, body?: object): Promise<T> => {
      const { refs } = body as { refs: string[] };
      return Promise.resolve({ headlines: refs.map((ref) => headline(ref, ref === "rule:5" ? "v2" : "v1")) } as T);
    };
    expect(await loadHeadlines(ask, drafts(150), new Map(), vi.fn(), signal())).toBe(false);
  });

  it("adds nothing once stopped, and asks no further", async () => {
    const { ask, asked, answer } = server();
    const stop = new AbortController();
    const added = vi.fn();
    const loading = loadHeadlines(ask, drafts(150), new Map(), added, stop.signal);
    stop.abort();
    answer(0, { headlines: [] });
    await expect(loading).rejects.toThrow();
    expect([added.mock.calls.length, asked.length, asked[0]?.signal]).toEqual([0, 1, stop.signal]);
  });
});
