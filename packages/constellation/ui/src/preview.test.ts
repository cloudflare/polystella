import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConstellationOverview } from "../../src/server/index.js";
import type { DraftsPreview, SourcePreview } from "../../src/server/preview.js";
import {
  NOTHING,
  type PinWarning,
  type Question,
  type Reply,
  type Shown,
  actionText,
  noteFor,
  pinWarnings,
  publishShown,
  put,
} from "./preview";
import { HttpError } from "./sync";

const source = (project: string, number: number | null): SourcePreview => ({
  project,
  source: "default",
  name: project,
  release: number === null ? null : { number, locales: ["de-DE"], dropped: [] },
  diffs: [],
  deleted: false,
  settings: false,
});
const answer = (fingerprint: string, number = 3): DraftsPreview => ({
  ...NOTHING,
  publish: { drafts: [{ ref: "term:a", version: "v1" }], removes: null, fingerprint },
  sources: [source("shop", number)],
});
const styleRule = (instruction: string): DraftsPreview["lines"][number] => ({
  list: "styleRules",
  entry: { category: "tone", instruction },
});
const PIN: PinWarning = { project: "shop", source: "default", pin: 1, next: 3, movable: true };
const shown = (fingerprint: string, number = 3, pins = [PIN]): Shown => ({ answer: answer(fingerprint, number), pins });
const publishedSince = new HttpError("Someone else published", 409, undefined, "PUBLISHED_SINCE");

describe("publishShown", () => {
  /** Publishes `shown("1.a")`. `refusals` are the server's answers in turn, null for a publish that went through. */
  async function press(refusals: unknown[], now: Shown | null) {
    const sent: unknown[] = [];
    const lookAgain = vi.fn(() => Promise.resolve(now));
    const send = (a: DraftsPreview) => {
      sent.push(a.publish?.fingerprint);
      return Promise.resolve(refusals.shift());
    };
    return { error: await publishShown(shown("1.a"), send, lookAgain), sent, looked: lookAgain.mock.calls.length };
  }

  it("publishes once when nothing is in the way", async () => {
    expect(await press([null], null)).toEqual({ error: null, sent: ["1.a"], looked: 0 });
  });

  it("looks again after someone else published, and publishes what reads the same", async () => {
    expect(await press([publishedSince, null], shown("2.b"))).toEqual({ error: null, sent: ["1.a", "2.b"], looked: 1 });
  });

  it.each<[string, Shown | null]>([
    ["another release number", shown("2.b", 4)],
    ["another pin", shown("2.b", 3, [{ ...PIN, pin: 2 }])],
    ["a pin the person may no longer move", shown("2.b", 3, [{ ...PIN, movable: false }])],
    ["no pin", shown("2.b", 3, [])],
    ["a draft that now needs approval", { ...shown("2.b"), answer: { ...answer("2.b"), publish: null } }],
    ["no answer, because a draft changed or is gone", null],
  ])("stops at %s", async (_what, now) => {
    expect(await press([publishedSince], now)).toEqual({ error: "Someone else published", sent: ["1.a"], looked: 1 });
  });

  // One of everything a person reads in the dialog; each change below must stop the publish.
  const full: Shown = {
    pins: [PIN],
    answer: {
      ...answer("1.a"),
      publish: {
        drafts: [{ ref: "term:a", version: "v1" }],
        fingerprint: "1.a",
        removes: {
          title: "Deletes shop",
          lines: [{ tone: "danger", text: "Deletes 2 entries", items: [], more: 0 }],
          blockedBy: [],
          needs: [],
          who: ["Ada"],
        },
      },
      request: { drafts: [{ ref: "rule:b", version: "v1" }], removes: null, needs: ["Shop · ja-JP"] },
      discarded: [{ why: "Inside what is removed", refs: ["term:c"] }],
      conflicts: ["term:d"],
      unchanged: [{ project: "blog", name: "Blog" }],
      lines: [styleRule("Korb")],
      sources: [{ ...source("shop", 3), diffs: [{ locale: "de-DE", removed: [], added: [0] }] }],
    },
  };
  const withAnswer = (change: Partial<DraftsPreview>): Shown => ({ ...full, answer: { ...full.answer, ...change } });
  const withPublish = (change: object): Shown =>
    withAnswer({ publish: { ...(full.answer.publish as object), ...change } as DraftsPreview["publish"] });

  it.each<[string, Shown]>([
    ["a version of a draft", withPublish({ drafts: [{ ref: "term:a", version: "v2" }] })],
    [
      "what it removes",
      withPublish({
        removes: {
          title: "Deletes shop",
          lines: [{ tone: "danger", text: "Deletes 3 entries", items: [], more: 0 }],
          blockedBy: [],
          needs: [],
          who: ["Ada"],
        },
      }),
    ],
    [
      "who can publish what it removes",
      withPublish({
        removes: {
          title: "Deletes shop",
          lines: [{ tone: "danger", text: "Deletes 2 entries", items: [], more: 0 }],
          blockedBy: [],
          needs: [],
          who: [],
        },
      }),
    ],
    ["what needs approval", withAnswer({ request: { drafts: [{ ref: "rule:b", version: "v1" }], removes: null, needs: [] } })],
    ["a draft a removal discards", withAnswer({ discarded: [] })],
    ["a conflict", withAnswer({ conflicts: [] })],
    ["a project nothing happens to", withAnswer({ unchanged: [] })],
    ["a line of a diff", withAnswer({ lines: [styleRule("Wagen")] })],
    [
      "the locales of a release",
      withAnswer({
        sources: [
          {
            ...source("shop", 3),
            release: { number: 3, locales: ["ja-JP"], dropped: [] },
            diffs: [{ locale: "de-DE", removed: [], added: [0] }],
          },
        ],
      }),
    ],
    [
      "a locale a release drops",
      withAnswer({
        sources: [
          {
            ...source("shop", 3),
            release: { number: 3, locales: ["de-DE"], dropped: ["ja-JP"] },
            diffs: [{ locale: "de-DE", removed: [], added: [0] }],
          },
        ],
      }),
    ],
    [
      "which lines a locale adds",
      withAnswer({ sources: [{ ...source("shop", 3), diffs: [{ locale: "de-DE", removed: [0], added: [] }] }] }),
    ],
    [
      "a source deleted",
      withAnswer({ sources: [{ ...source("shop", 3), deleted: true, diffs: [{ locale: "de-DE", removed: [], added: [0] }] }] }),
    ],
    [
      "a source's settings",
      withAnswer({ sources: [{ ...source("shop", 3), settings: true, diffs: [{ locale: "de-DE", removed: [], added: [0] }] }] }),
    ],
  ])("stops when it reads differently in %s", async (_what, now) => {
    const sent: unknown[] = [];
    const send = (a: DraftsPreview) => (sent.push(a.publish?.fingerprint), Promise.resolve(sent.length === 1 ? publishedSince : null));
    const error = await publishShown(
      { ...full, answer: { ...full.answer, publish: full.answer.publish && { ...full.answer.publish, fingerprint: "1.a" } } },
      send,
      () => Promise.resolve(now),
    );
    expect([error, sent]).toEqual(["Someone else published", ["1.a"]]);
  });

  it("publishes what reads the same, whatever its fingerprint, and sends the new one", async () => {
    const same = withPublish({ fingerprint: "9.z" });
    const sent: unknown[] = [];
    const send = (a: DraftsPreview) => (sent.push(a.publish?.fingerprint), Promise.resolve(sent.length === 1 ? publishedSince : null));
    expect(await publishShown(full, send, () => Promise.resolve(same))).toBeNull();
    expect(sent).toEqual(["1.a", "9.z"]);
  });

  it("looks again only once for each press", async () => {
    expect(await press([publishedSince, publishedSince], shown("2.b"))).toEqual({
      error: "Someone else published",
      sent: ["1.a", "2.b"],
      looked: 1,
    });
  });

  it.each([new HttpError("A draft changed", 409), new HttpError("You can't publish", 403), new TypeError("Failed to fetch")])(
    "stops without looking again: %s",
    async (refusal) => {
      expect(await press([refusal], shown("2.b"))).toEqual({ error: refusal.message, sent: ["1.a"], looked: 0 });
    },
  );
});

describe("what the button and the release note say", () => {
  const refs = (n: number) => Array.from({ length: n }, (_, i) => ({ ref: `term:${i}`, version: "v1" }));
  const removes = (blockedBy: string[]) => ({ title: "Deletes shop", lines: [], blockedBy, needs: [], who: [] });
  const publish = (n: number, blockedBy?: string[]) => ({
    drafts: refs(n),
    removes: blockedBy ? removes(blockedBy) : null,
    fingerprint: "1",
  });
  const request = (n: number) => ({ drafts: refs(n), removes: null, needs: [] });

  it("counts the changes", () => {
    expect(actionText({ publish: publish(1), request: null })).toBe("Publish 1 change");
    expect(actionText({ publish: publish(2340), request: null })).toBe("Publish 2,340 changes");
    expect(actionText({ publish: publish(40), request: request(12) })).toBe("Publish 40, request 12");
    expect(actionText({ publish: null, request: request(12) })).toBe("Request approval for 12 changes");
    expect(actionText({ publish: publish(2, ["Ada's request"]), request: null })).toBe("Blocked by a pending request");
    expect(actionText({ publish: publish(2, []), request: null })).toBe("Publish 2 changes");
    expect(actionText(NOTHING)).toBe("Publish");
  });

  it("names the first titles, and counts the rest", () => {
    const note = (titles: string[], ...parts: [number, number]) =>
      noteFor({ ...NOTHING, titles, publish: parts[0] ? publish(parts[0]) : null, request: parts[1] ? request(parts[1]) : null });
    expect(note(["Cart", "Refund"], 2, 0)).toBe("Cart, Refund");
    expect(note(["Cart", "Refund"], 1, 2)).toBe("Cart, Refund and 1 more");
    expect(note(["Cart"], 0, 1001)).toBe("Cart and 1,000 more");
    expect(noteFor(NOTHING)).toBe("");
  });
});

describe("pinWarnings", () => {
  it("warns about pinned sources that get a release, and says whether this person can move the pin", () => {
    const state = {
      me: { grants: [{ project: "shop", source: "*", locale: "*" }] },
      sourceDelivery: ["shop", "blog", "quiet"].map((project) => ({ project, source: "default", pin: 1 })),
      retiredSources: [],
    } as unknown as ConstellationOverview;
    const sources = [source("shop", 3), source("blog", 7), source("quiet", null), source("unpinned", 2)];
    expect(pinWarnings(sources, state)).toEqual([PIN, { project: "blog", source: "default", pin: 1, next: 7, movable: false }]);
  });
});

describe("put", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  const STATE = { drafts: [] } as unknown as ConstellationOverview;
  const NEWER = { drafts: [] } as unknown as ConstellationOverview;
  const behind = new HttpError("One of these drafts changed", 409);
  const elapse = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

  /** One screen. `answers` are the server's in turn, an error for a refusal, and `reloads` what each reload brings. */
  function screen(answers: unknown[], reloads: (ConstellationOverview | null | Promise<ConstellationOverview | null>)[] = []) {
    const replies: Reply<unknown>[] = [];
    const ask = vi.fn((_body: object, _signal: AbortSignal): Promise<unknown> => {
      const next = answers.shift();
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    });
    const reload = vi.fn(() => Promise.resolve(reloads.shift() ?? null));
    const reloaded = { body: null };
    const put_ = (question: Question, { delay = 0, state = STATE } = {}) =>
      put(question, { delay, ask, state, reload, reloaded }, (r) => replies.push(r));
    return { ask, reload, replies, put: put_ };
  }
  const about = (draft: string): Question => ({ body: { draft } });

  it("asks after the delay, and gives the answer or the error with its question", async () => {
    const { ask, reload, replies, put } = screen(["yes", new Error("no")]);
    const [first, second] = [about("a"), about("b")];
    put(first, { delay: 250 });
    await elapse(249);
    expect(ask).not.toHaveBeenCalled();
    await elapse(1);
    put(second);
    await elapse();
    expect(replies).toEqual([
      { question: first, answer: "yes" },
      { question: second, error: new Error("no") },
    ]);
    expect(replies[0]?.question).toBe(first);
    expect(reload).not.toHaveBeenCalled();
  });

  it("never asks once stopped, and drops an answer or a refusal that comes after", async () => {
    let answerLate!: (answer: unknown) => void;
    const late = () => new Promise((resolve) => (answerLate = resolve));
    const { ask, reload, replies, put } = screen([late(), late().then(() => Promise.reject(behind))]);
    put(about("a"), { delay: 250 })();
    await elapse(1000);
    expect(ask).not.toHaveBeenCalled();
    const stop = put(about("a"));
    await elapse();
    stop();
    expect(ask.mock.calls[0]?.[1].aborted).toBe(true);
    const stopSecond = put(about("a"));
    await elapse();
    stopSecond();
    answerLate("late");
    await elapse();
    expect([replies, reload.mock.calls.length]).toEqual([[], 0]);
  });

  describe("after a 409", () => {
    it("says nothing when the reload brings a new state, which asks again", async () => {
      const { reload, replies, put } = screen([behind, "yes"], [NEWER]);
      put(about("a"));
      await elapse();
      expect([replies, reload.mock.calls.length]).toEqual([[], 1]);
      const again = about("a");
      put(again, { state: NEWER });
      await elapse();
      expect(replies).toEqual([{ question: again, answer: "yes" }]);
    });

    it.each([
      ["brings nothing new", STATE],
      ["fails", null],
    ])("gives the refusal when the reload %s", async (_what, found) => {
      const { reload, replies, put } = screen([behind], [found]);
      const question = about("a");
      put(question);
      await elapse();
      expect([replies, reload.mock.calls.length]).toEqual([[{ question, error: behind }], 1]);
    });

    it("gives a second refusal of the same body without another reload", async () => {
      const { reload, replies, put } = screen([behind, behind], [NEWER, NEWER]);
      put(about("a"));
      await elapse();
      const again = about("a");
      put(again, { state: NEWER });
      await elapse();
      expect([replies, reload.mock.calls.length]).toEqual([[{ question: again, error: behind }], 1]);
    });

    it("reloads again when someone tries again after a failed reload", async () => {
      const { reload, replies, put } = screen([behind, behind, "yes"], [null, NEWER]);
      put(about("a"));
      await elapse();
      expect(replies).toHaveLength(1);
      put(about("a"));
      await elapse();
      expect([replies.length, reload.mock.calls.length]).toEqual([1, 2]);
      put(about("a"), { state: NEWER });
      await elapse();
      expect(replies.at(-1)).toMatchObject({ answer: "yes" });
    });

    it("reloads for another body, also right after one for this body", async () => {
      const { reload, put } = screen([behind, behind], [NEWER, NEWER]);
      put(about("a"));
      await elapse();
      put(about("b"), { state: NEWER });
      await elapse();
      expect(reload).toHaveBeenCalledTimes(2);
    });

    it("gives nothing when the question changed during the reload", async () => {
      let end!: (state: null) => void;
      const { replies, put } = screen([behind], [new Promise((resolve) => (end = resolve))]);
      const stop = put(about("a"));
      await elapse();
      stop();
      end(null);
      await elapse();
      expect(replies).toEqual([]);
    });
  });
});
