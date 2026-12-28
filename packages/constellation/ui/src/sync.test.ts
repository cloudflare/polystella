import { describe, expect, it } from "vitest";
import { type Entity, applyChanges } from "../../src/index.js";
import type { EntriesNow } from "../../src/server/handler.js";
import type { ConstellationState } from "../../src/server/index.js";
import { GLOBAL, rule, workspace } from "../../tests/fixtures.js";
import { type DraftItem, type SeenItem, UNSAVED, createSync } from "./sync";

const draftOf = (id: string): ConstellationState["drafts"][number] => ({
  id,
  ref: `rule:${id}`,
  scope: GLOBAL,
  before: null,
  after: { kind: "rule", value: rule(id, id, GLOBAL, id) },
  by: "inger@example.com",
  at: "",
  version: `of ${id}`,
});

const state = (...drafts: string[]): ConstellationState => ({
  me: { email: "inger@example.com", name: "Inger", grants: [], admin: true },
  workspace: workspace(),
  drafts: drafts.map(draftOf),
  releases: [],
  people: [],
  serviceAccounts: [],
  credentials: [],
  sourceDelivery: [],
  retiredSources: [],
  reviews: [],
  requests: [],
  events: [],
  formats: [],
  models: null,
  modelPrices: { from: [], refetchable: false },
  database: null,
  modelSettings: [],
  signIn: "external",
});

const saveRule = (id: string): DraftItem[] => [{ after: { kind: "rule", value: rule(id, id, GLOBAL, id) } }];
/** What the server answers for entries: their drafts, and what's published of those without one. */
const entries = (drafts: ConstellationState["drafts"], gone: EntriesNow["gone"] = []): EntriesNow => ({ drafts, gone });
const saved = (id: string) => new Response(JSON.stringify(entries([draftOf(id)])));
const noConflict = () => Promise.reject(new Error("Nothing conflicts here"));
const ok = (s: ConstellationState) => new Response(JSON.stringify(s));
const failure = (status: number, error: string) => new Response(JSON.stringify({ error }), { status });
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A fetch whose requests stay open until the test answers them, oldest first. */
function stubServer() {
  const calls: string[] = [];
  const bodies: unknown[] = [];
  const signals: (AbortSignal | null | undefined)[] = [];
  const open: ((answer: Response | Error) => void)[] = [];
  const fetch = (path: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${path}`);
    bodies.push(typeof init?.body === "string" ? JSON.parse(init.body) : undefined);
    signals.push(init?.signal);
    return new Promise<Response>((resolve, reject) => open.push((a) => (a instanceof Error ? reject(a) : resolve(a))));
  };
  const answer = async (a: Response | Error) => {
    await flush();
    const settle = open.shift();
    if (!settle) throw new Error("No request is open");
    settle(a);
    await flush();
  };
  return { calls, bodies, signals, fetch, answer };
}

async function setup(initial = state()) {
  const server = stubServer();
  const shown: ConstellationState[] = [];
  const errors: string[] = [];
  /** Conflicts waiting for a choice, oldest first. */
  const asked: { items: SeenItem[]; now: EntriesNow; choose: (mine: boolean) => void }[] = [];
  const decide = (items: SeenItem[], now: EntriesNow) => new Promise<boolean>((choose) => asked.push({ items, now, choose }));
  const sync = createSync({ fetch: server.fetch, show: (s) => shown.push(s), fail: (m) => errors.push(m), decide });
  const loaded = sync.load();
  await server.answer(ok(initial));
  await loaded;
  const shownDrafts = () => shown.at(-1)?.drafts.map((d) => d.ref);
  const shownVersions = () => shown.at(-1)?.drafts.map((d) => d.version);
  const shownTexts = () => {
    const last = shown.at(-1);
    return last && applyChanges(last.workspace, last.drafts).rules.map((r) => r.instruction);
  };
  return { server, sync, errors, asked, shown, shownDrafts, shownVersions, shownTexts };
}

describe("sync", () => {
  it("sends one request at a time, in order, and keeps later edits on screen while earlier answers land", async () => {
    const { server, sync, shownDrafts } = await setup();
    const first = sync.save(saveRule("a"));
    const second = sync.save(saveRule("b"));
    await flush();
    expect(server.calls).toEqual(["GET /api/state", "POST /api/drafts"]);
    expect(shownDrafts()).toEqual(["rule:a", "rule:b"]);
    await server.answer(saved("a"));
    expect(server.calls).toHaveLength(3);
    expect(shownDrafts()).toEqual(["rule:a", "rule:b"]);
    await server.answer(saved("b"));
    expect(await first).toBe(true);
    expect(await second).toBe(true);
    expect(shownDrafts()).toEqual(["rule:a", "rule:b"]);
  });

  it("gives an edit no version until its save is answered, so nobody can publish it before", async () => {
    const { server, sync, shownVersions } = await setup();
    const save = sync.save(saveRule("a"));
    expect(shownVersions()).toEqual([UNSAVED]);
    await server.answer(saved("a"));
    await save;
    expect(shownVersions()).toEqual(["of a"]);
  });

  it("puts back the drafts from before a failed save, even when the reload after it fails too", async () => {
    const { server, sync, errors, shownDrafts } = await setup();
    const save = sync.save(saveRule("a"));
    expect(shownDrafts()).toEqual(["rule:a"]);
    await server.answer(failure(400, "rule.category is too long"));
    expect(await save).toBe(false);
    expect(shownDrafts()).toEqual([]);
    await server.answer(new TypeError("Failed to fetch"));
    expect(server.calls).toEqual(["GET /api/state", "POST /api/drafts", "GET /api/state"]);
    expect(shownDrafts()).toEqual([]);
    expect(errors).toEqual(["rule.category is too long"]);
  });

  it("holds a newer save until the reload after a failure answers, so the reload's older state can't replace it", async () => {
    const { server, sync, shownDrafts } = await setup();
    const failed = sync.save(saveRule("a"));
    await server.answer(failure(409, "Someone else published at the same time"));
    await failed;
    const next = sync.save(saveRule("b"));
    await flush();
    expect(server.calls.at(-1)).toBe("GET /api/state");
    await server.answer(ok(state()));
    expect(shownDrafts()).toEqual(["rule:b"]);
    await server.answer(saved("b"));
    await next;
    expect(server.calls).toEqual(["GET /api/state", "POST /api/drafts", "GET /api/state", "POST /api/drafts"]);
    expect(shownDrafts()).toEqual(["rule:b"]);
  });

  it("keeps a queued edit on screen when the edit before it fails", async () => {
    const { server, sync, errors, shownDrafts } = await setup();
    const first = sync.save(saveRule("a"));
    const second = sync.save(saveRule("b"));
    expect(shownDrafts()).toEqual(["rule:a", "rule:b"]);
    await server.answer(failure(400, "rule.category is too long"));
    expect(await first).toBe(false);
    expect(shownDrafts()).toEqual(["rule:b"]);
    await server.answer(saved("b"));
    expect(await second).toBe(true);
    await server.answer(ok(state("b")));
    expect(server.calls).toEqual(["GET /api/state", "POST /api/drafts", "POST /api/drafts", "GET /api/state"]);
    expect(shownDrafts()).toEqual(["rule:b"]);
    expect(errors).toEqual(["rule.category is too long"]);
    expect(sync.pending()).toBe(false);
  });

  it("shares one reload between calls made while it waits in line", async () => {
    const { server, sync } = await setup();
    const save = sync.save(saveRule("a"));
    const reloads = [sync.load(), sync.load()];
    await server.answer(saved("a"));
    await save;
    await server.answer(ok(state("a")));
    expect(await Promise.all(reloads)).toEqual([true, true]);
    expect(server.calls).toEqual(["GET /api/state", "POST /api/drafts", "GET /api/state"]);
  });

  it("saves an edit made during a slow request beside the line, and reloads after both without losing it", async () => {
    const server = stubServer();
    const shown: ConstellationState[] = [];
    const errors: string[] = [];
    // The slow request is answered by hand, so it can end after a request sent later.
    let endSlow!: (answer: Response) => void;
    const slow = new Promise<Response>((resolve) => (endSlow = resolve));
    const fetch = (path: string, init?: RequestInit) => (path === "/slow" ? slow : server.fetch(path, init));
    const sync = createSync({ fetch, show: (s) => shown.push(s), fail: (m) => errors.push(m), decide: noConflict });
    const shownDrafts = () => shown.at(-1)?.drafts.map((d) => d.ref);
    const loaded = sync.load();
    await server.answer(ok(state()));
    await loaded;

    const refetch = sync.aside<{ failed: string[] }>("/slow", {});
    const first = sync.save(saveRule("a"));
    await server.answer(saved("a"));
    expect(await first).toBe(true);
    const second = sync.save(saveRule("b"));
    await flush();
    endSlow(new Response(JSON.stringify({ failed: ["workers-ai"] })));
    expect(await refetch).toEqual({ failed: ["workers-ai"] });
    await flush();
    // The reload waits for the second edit, which is still on its way.
    expect(server.calls).toEqual(["GET /api/state", "POST /api/drafts", "POST /api/drafts"]);
    expect(shownDrafts()).toEqual(["rule:a", "rule:b"]);
    await server.answer(saved("b"));
    await second;
    expect(server.calls.at(-1)).toBe("GET /api/state");
    await server.answer(ok(state("a", "b")));
    expect(shownDrafts()).toEqual(["rule:a", "rule:b"]);
    expect(errors).toEqual([]);
  });

  it("throws the error of a request beside the line instead of showing it, and reloads", async () => {
    const { server, sync, errors } = await setup();
    const refetch = sync.aside("/api/model-prices/refresh", {}).catch((e: unknown) => e);
    await server.answer(failure(429, "Prices were just updated. Try again in 40 seconds."));
    expect(await refetch).toMatchObject({ message: "Prices were just updated. Try again in 40 seconds.", status: 429 });
    await flush();
    expect(server.calls.at(-1)).toBe("GET /api/state");
    expect(errors).toEqual([]);
  });

  it("reads beside the line without reloading, and reloads after throwing a failed read's error", async () => {
    const { server, sync, errors } = await setup();
    const save = sync.save(saveRule("a"));
    await flush();
    const opened = sync.read("/api/requests/r1");
    await flush();
    expect(server.calls).toEqual(["GET /api/state", "POST /api/drafts", "GET /api/requests/r1"]);
    await server.answer(saved("a"));
    await save;
    await server.answer(new Response(JSON.stringify({ id: "r1", changes: [] })));
    expect(await opened).toEqual({ id: "r1", changes: [] });
    await flush();
    expect(server.calls).toHaveLength(3);

    const closed = sync.read("/api/requests/r1").catch((e: unknown) => e);
    await server.answer(failure(409, "This request is already closed"));
    expect(await closed).toMatchObject({ message: "This request is already closed", status: 409 });
    await flush();
    expect(server.calls.at(-1)).toBe("GET /api/state");
    expect(errors).toEqual([]);
  });

  it("gives a failed write's error to its own handler instead of showing it, and still reloads", async () => {
    const { server, sync, errors } = await setup();
    const own: string[] = [];
    const approved = sync.write("/api/requests/r1/approve", {}, (message) => own.push(message));
    await server.answer(failure(409, "This request is already closed"));
    expect(await approved).toBeNull();
    await flush();
    expect(server.calls.at(-1)).toBe("GET /api/state");
    expect(own).toEqual(["This request is already closed"]);
    expect(errors).toEqual([]);
  });

  it("doesn't count a request beside the line as unsaved work, and lets an edit go at once", async () => {
    const { server, sync } = await setup();
    const refetch = sync.aside("/api/model-prices/refresh", {});
    await flush();
    expect(sync.pending()).toBe(false);
    void sync.save(saveRule("a"));
    await flush();
    expect(server.calls).toEqual(["GET /api/state", "POST /api/model-prices/refresh", "POST /api/drafts"]);
    expect(sync.pending()).toBe(true);
    await server.answer(new Response("{}"));
    await refetch;
    await server.answer(saved("a"));
  });

  it("reports the HTTP status when loading the state fails, and none for a network error", async () => {
    const server = stubServer();
    const failures: [string, number | undefined][] = [];
    const sync = createSync({ fetch: server.fetch, show: () => {}, fail: (m, status) => failures.push([m, status]), decide: noConflict });
    const signedOut = sync.load();
    await server.answer(failure(401, "Sign in first"));
    expect(await signedOut).toBe(false);
    const offline = sync.load();
    await server.answer(new TypeError("Failed to fetch"));
    expect(await offline).toBe(false);
    const quiet = sync.load(true);
    await server.answer(failure(401, "Sign in first"));
    await quiet;
    expect(failures).toEqual([
      ["Sign in first", 401],
      ["Failed to fetch", undefined],
    ]);
  });

  it("gives a failed write's error no status", async () => {
    const server = stubServer();
    const failures: [string, number | undefined][] = [];
    const sync = createSync({ fetch: server.fetch, show: () => {}, fail: (m, status) => failures.push([m, status]), decide: noConflict });
    const saved = sync.write("/api/drafts", {});
    await server.answer(failure(401, "Sign in first"));
    expect(await saved).toBeNull();
    expect(failures).toEqual([["Sign in first", undefined]]);
  });
});

describe("saving over the text someone saw", () => {
  const BOB = "roberta@example.com";
  const text = (instruction: string): Entity => ({ kind: "rule", value: rule("a", "a", GLOBAL, instruction) });
  const draft = (instruction: string | null, by = "inger@example.com") => ({
    ...draftOf("a"),
    before: text("Published."),
    after: instruction === null ? null : text(instruction),
    by,
    version: `of ${instruction}`,
  });
  const published = () => ({ ...state(), workspace: workspace({ rules: [rule("a", "a", GLOBAL, "Published.")] }) });
  const answers = (now: EntriesNow, status = 200) =>
    new Response(JSON.stringify(status === 200 ? now : { error: "Someone else changed this", ...now }), { status });
  const conflict = (...args: Parameters<typeof entries>) => answers(entries(...args), 409);
  const seenIn = (body: unknown) => (body as { items: SeenItem[] }).items.map((i) => i.base);

  it("sends the text on screen, or the one a form was opened with", async () => {
    const { server, sync } = await setup(published());
    void sync.save([{ after: text("One.") }]);
    await server.answer(answers(entries([draft("One.")])));
    void sync.save([{ after: text("Two."), base: text("Older.") }]);
    await server.answer(answers(entries([draft("Two.")])));
    void sync.save([{ ref: "rule:a", after: null }]);
    await server.answer(answers(entries([draft(null)])));
    void sync.save([{ after: text("Three.") }, ...saveRule("new")]);
    await flush();
    expect(server.bodies.slice(1).map(seenIn)).toEqual([[text("Published.")], [text("Older.")], [text("Two.")], [null, null]]);
  });

  it("compares a second quick edit, and a form that goes on, with what the server made of the first", async () => {
    const { server, sync, asked } = await setup(published());
    const first = sync.save([{ after: text("One. ") }]);
    const second = sync.save([{ after: text("Two.") }]);
    await server.answer(answers(entries([draft("One.")])));
    await first;
    await server.answer(answers(entries([draft("Two.")])));
    await second;
    const form = sync.save([{ after: text("Three."), base: text("One. ") }]);
    await server.answer(answers(entries([draft("Three.")])));
    expect(await form).toBe(true);
    expect(server.bodies.slice(1).map(seenIn)).toEqual([[text("Published.")], [text("One.")], [text("One.")]]);
    expect(asked).toEqual([]);
  });

  it("isn't a conflict with yourself when a form saves again before its earlier saves are answered", async () => {
    const { server, sync, asked } = await setup(published());
    const base = text("Published.");
    const saves = ["One. ", "Two.", "Three."].map((t) => sync.save([{ after: text(t), base }]));
    for (const t of ["One.", "Two.", "Three."]) await server.answer(answers(entries([draft(t)])));
    expect(await Promise.all(saves)).toEqual([true, true, true]);
    expect(server.bodies.slice(1).map(seenIn)).toEqual([[base], [text("One.")], [text("Two.")]]);
    expect(asked).toEqual([]);
  });

  it("asks about a hidden edit too, and shows theirs when that's kept", async () => {
    const { server, sync, asked, shownTexts } = await setup(published());
    const save = sync.save([{ after: text("Mine.") }], { hidden: true });
    await server.answer(conflict([draft("Theirs.", BOB)]));
    asked[0]?.choose(false);
    expect(await save).toBe(false);
    expect([shownTexts(), sync.pending()]).toEqual([["Theirs."], false]);
  });

  it("compares a second quick edit with the text from before the first when the first fails", async () => {
    const { server, sync } = await setup(published());
    const first = sync.save([{ after: text("One.") }]);
    const second = sync.save([{ after: text("Two.") }]);
    await server.answer(failure(400, "rule.instruction is too long"));
    expect(await first).toBe(false);
    await server.answer(answers(entries([draft("Two.")])));
    expect(await second).toBe(true);
    expect(server.bodies.slice(1, 3).map(seenIn)).toEqual([[text("Published.")], [text("Published.")]]);
  });

  it("asks which text to keep, and saves mine over theirs once told so, asking again if it changed again", async () => {
    const { server, sync, asked, errors, shownTexts } = await setup(published());
    const save = sync.save([{ after: text("Mine.") }]);
    await server.answer(conflict([draft("Theirs.", BOB)]));
    expect(asked).toMatchObject([{ items: [{ ref: "rule:a", after: text("Mine.") }], now: { drafts: [{ by: BOB }] } }]);
    // Nothing is lost while it waits: the edit stays on screen and counts as unsaved work.
    expect(shownTexts()).toEqual(["Mine."]);
    expect(sync.pending()).toBe(true);
    asked[0]?.choose(true);
    await server.answer(conflict([draft("Theirs again.", BOB)]));
    asked[1]?.choose(true);
    await server.answer(answers(entries([draft("Mine.")])));
    expect(await save).toBe(true);
    expect(server.bodies.slice(1).map(seenIn)).toEqual([[text("Published.")], [text("Theirs.")], [text("Theirs again.")]]);
    expect(shownTexts()).toEqual(["Mine."]);
    expect([sync.pending(), errors]).toEqual([false, []]);
  });

  it("shows theirs without reloading when that's kept", async () => {
    const { server, sync, asked, errors, shownTexts } = await setup(published());
    const save = sync.save([{ after: text("Mine.") }]);
    await server.answer(conflict([draft("Theirs.", BOB)]));
    asked[0]?.choose(false);
    expect(await save).toBe(false);
    expect(shownTexts()).toEqual(["Theirs."]);
    expect(server.calls).toHaveLength(2);
    expect([sync.pending(), errors]).toEqual([false, []]);
  });

  it("shows what's published when their draft is gone, and nothing when that's gone too", async () => {
    const { server, sync, asked, shownTexts } = await setup({ ...published(), drafts: [draft("Theirs.", BOB)] });
    for (const [now, shown] of [
      [text("Published again."), ["Published again."]],
      [null, []],
    ] as const) {
      const save = sync.save([{ after: text("Mine.") }]);
      await server.answer(conflict([], [{ ref: "rule:a", published: now }]));
      asked.at(-1)?.choose(false);
      expect(await save).toBe(false);
      expect(shownTexts()).toEqual(shown);
    }
  });

  it("holds later edits and reloads until someone chose, and asks about an edit made on top of a dropped one", async () => {
    const { server, sync, asked, shownTexts } = await setup(published());
    const first = sync.save([{ after: text("One.") }]);
    const second = sync.save([{ after: text("Two.") }]);
    await server.answer(conflict([draft("Theirs.", BOB)]));
    void sync.load(true);
    await flush();
    expect(server.calls).toHaveLength(2);
    asked[0]?.choose(false);
    expect(await first).toBe(false);
    await server.answer(conflict([draft("Theirs.", BOB)]));
    expect(seenIn(server.bodies[2])).toEqual([text("Published.")]);
    asked[1]?.choose(false);
    expect(await second).toBe(false);
    expect(shownTexts()).toEqual(["Theirs."]);
  });

  it("asks only about the entries that changed, and sends the whole save again", async () => {
    const { server, sync, asked } = await setup(published());
    const save = sync.save([{ after: text("Mine.") }, ...saveRule("new")]);
    await server.answer(conflict([draft("Theirs.", BOB)]));
    expect(asked[0]?.items.map((i) => i.ref)).toEqual(["rule:a"]);
    asked[0]?.choose(true);
    await flush();
    expect(seenIn(server.bodies[2])).toEqual([text("Theirs."), null]);
    await server.answer(answers(entries([draft("Mine."), draftOf("new")])));
    expect(await save).toBe(true);
  });

  it("puts the edit back, shows the error and reloads when the network fails after choosing mine", async () => {
    const { server, sync, asked, errors, shownTexts } = await setup(published());
    const save = sync.save([{ after: text("Mine.") }]);
    await server.answer(conflict([draft("Theirs.", BOB)]));
    asked[0]?.choose(true);
    await server.answer(new TypeError("Failed to fetch"));
    expect(await save).toBe(false);
    expect(server.calls).toEqual(["GET /api/state", "POST /api/drafts", "POST /api/drafts", "GET /api/state"]);
    await server.answer(ok({ ...published(), drafts: [draft("Theirs.", BOB)] }));
    expect([shownTexts(), errors, sync.pending()]).toEqual([["Theirs."], ["Failed to fetch"], false]);
  });

  it("compares a third queued edit with the text from before the second, when the first was tidied and the second fails", async () => {
    const { server, sync } = await setup(published());
    const first = sync.save([{ after: text("One. ") }]);
    const second = sync.save([{ after: text("Two.") }]);
    const third = sync.save([{ after: text("Three.") }]);
    await server.answer(answers(entries([draft("One.")])));
    await server.answer(failure(400, "rule.instruction is too long"));
    await server.answer(answers(entries([draft("Three.")])));
    expect([await first, await second, await third]).toEqual([true, false, true]);
    expect(server.bodies.slice(1, 4).map(seenIn)).toEqual([[text("Published.")], [text("One.")], [text("One.")]]);
  });

  it("holds a write and a send behind a choice, and runs them after the save went through", async () => {
    const { server, sync, asked } = await setup(published());
    const save = sync.save([{ after: text("Mine.") }]);
    await server.answer(conflict([draft("Theirs.", BOB)]));
    const publishing = sync.write("/api/publish", {});
    const sending = sync.send("/api/import", {});
    await flush();
    expect(server.calls).toHaveLength(2);
    asked[0]?.choose(true);
    await server.answer(answers(entries([draft("Mine.")])));
    await save;
    await server.answer(ok(published()));
    await publishing;
    await server.answer(new Response("{}"));
    await sending;
    expect(server.calls.slice(2)).toEqual(["POST /api/drafts", "POST /api/publish", "POST /api/import", "GET /api/state"]);
  });

  describe("when some entries have a draft and some don't", () => {
    const ruleText = (id: string, instruction: string): Entity => ({ kind: "rule", value: rule(id, id, GLOBAL, instruction) });
    const two = (): DraftItem[] => [{ after: text("Mine.") }, { after: ruleText("b", "Mine b.") }];
    const both = () => ({
      ...state(),
      workspace: workspace({ rules: [rule("a", "a", GLOBAL, "Published."), rule("b", "b", GLOBAL, "Published b.")] }),
    });

    it("shows each as the server says, with the draft or what's published, once theirs are kept", async () => {
      const { server, sync, asked, shownTexts } = await setup(both());
      const save = sync.save(two());
      await server.answer(conflict([draft("Theirs.", BOB)], [{ ref: "rule:b", published: ruleText("b", "Changed b.") }]));
      expect(asked[0]?.items.map((i) => i.ref)).toEqual(["rule:a", "rule:b"]);
      asked[0]?.choose(false);
      expect(await save).toBe(false);
      expect(shownTexts()?.sort()).toEqual(["Changed b.", "Theirs."]);
    });

    it("sends each again over what the server says it is, also when that's nothing published", async () => {
      const { server, sync, asked } = await setup(both());
      const save = sync.save(two());
      await server.answer(conflict([draft("Theirs.", BOB)], [{ ref: "rule:b", published: null }]));
      asked[0]?.choose(true);
      await server.answer(answers(entries([draft("Mine.")])));
      await save;
      expect(seenIn(server.bodies[2])).toEqual([text("Theirs."), null]);
    });
  });

  it("keeps a hidden edit off the screen until it's saved, but counts it as unsaved work", async () => {
    const { server, sync, shownTexts } = await setup(published());
    const save = sync.save([{ after: text("Mine.") }], { hidden: true });
    expect([shownTexts(), sync.pending()]).toEqual([["Published."], true]);
    const next = sync.save([{ after: text("Mine too.") }]);
    await server.answer(answers(entries([draft("Mine.")])));
    await save;
    await server.answer(answers(entries([draft("Mine too.")])));
    await next;
    expect(server.bodies.slice(1).map(seenIn)).toEqual([[text("Published.")], [text("Mine.")]]);
    expect(shownTexts()).toEqual(["Mine too."]);
  });

  describe("asking and reloading next to saves", () => {
    const preview = () => new Response(JSON.stringify({ sources: [] }));

    it("holds a question behind a choice between two texts, and sends it once the save went through", async () => {
      const { server, sync, asked } = await setup(published());
      const save = sync.save([{ after: text("Mine.") }]);
      await server.answer(conflict([draft("Theirs.", BOB)]));
      const asking = sync.ask("/api/preview", {});
      await flush();
      expect(server.calls.slice(1)).toEqual(["POST /api/drafts"]);
      asked[0]?.choose(true);
      await server.answer(answers(entries([draft("Mine.")])));
      expect(await save).toBe(true);
      expect(server.calls.slice(1)).toEqual(["POST /api/drafts", "POST /api/drafts", "POST /api/preview"]);
      await server.answer(preview());
      expect(await asking).toEqual({ sources: [] });
    });

    it("sends a question after a save the server refused", async () => {
      const { server, sync } = await setup(published());
      const refused = sync.save([{ after: text("Mine.") }]);
      const asking = sync.ask("/api/preview", {});
      await flush();
      expect(server.calls.slice(1)).toEqual(["POST /api/drafts"]);
      await server.answer(failure(400, "rule.instruction is too long"));
      expect(await refused).toBe(false);
      await flush();
      // The refusal also reloads the state; the question goes out beside it.
      const rest = server.calls.slice(2);
      expect(rest.sort()).toEqual(["GET /api/state", "POST /api/preview"]);
      for (const call of server.calls.slice(2)) await server.answer(call === "GET /api/state" ? ok(published()) : preview());
      expect(await asking).toEqual({ sources: [] });
    });

    it("sends a question after a save whose person kept the other text", async () => {
      const { server, sync, asked } = await setup(published());
      const kept = sync.save([{ after: text("Mine.") }]);
      await server.answer(conflict([draft("Theirs.", BOB)]));
      const asking = sync.ask("/api/preview", {});
      asked[0]?.choose(false);
      expect(await kept).toBe(false);
      await flush();
      expect(server.calls.slice(1)).toEqual(["POST /api/drafts", "POST /api/preview"]);
      await server.answer(preview());
      expect(await asking).toEqual({ sources: [] });
    });

    it("tells the server's own 404 from one that means the page is old", async () => {
      const { server, sync } = await setup();
      const asking = sync.ask("/api/preview", {}).catch((e: unknown) => e);
      await server.answer(failure(404, "No such request"));
      expect(await asking).toMatchObject({ message: "No such request", status: 404 });
    });

    it("never sends a question whose caller gave up while it waited for its turn", async () => {
      const { server, sync } = await setup(published());
      const stop = new AbortController();
      void sync.save([{ after: text("Mine.") }]);
      const asking = sync.ask("/api/preview", {}, stop.signal).catch((e: unknown) => e);
      stop.abort();
      await server.answer(answers(entries([draft("Mine.")])));
      expect(await asking).toBeInstanceOf(DOMException);
      expect(server.calls.at(-1)).toBe("POST /api/drafts");
    });

    it("stops a question that is on its way when the caller gives up", async () => {
      const { server, sync } = await setup(published());
      const stop = new AbortController();
      void sync.save([{ after: text("Mine.") }]);
      const asking = sync.ask("/api/preview", {}, stop.signal).catch((e: unknown) => e);
      await server.answer(answers(entries([draft("Mine.")])));
      const signal = server.signals.at(-1);
      expect([server.calls.at(-1), signal?.aborted]).toEqual(["POST /api/preview", false]);
      stop.abort();
      expect(signal?.aborted).toBe(true);
      await server.answer(new DOMException("aborted", "AbortError"));
      expect(await asking).toBeInstanceOf(DOMException);
    });

    it("gives back the state it already had when the text is the same again, however the screen got away from it", async () => {
      const { server, sync, asked, shown } = await setup(published());
      const first = shown[0];
      // A write answered another state, and a failed save merged what its conflict said.
      const writing = sync.write("/api/publish", {});
      await server.answer(ok({ ...published(), drafts: [draft("Theirs.", BOB)] }));
      await writing;
      expect(shown.at(-1)).not.toBe(first);
      const reloading = sync.reload();
      await server.answer(ok(published()));
      expect(await reloading).toBe(first);
      expect(shown.at(-1)).toBe(first);
      const save = sync.save([{ after: text("Mine.") }]);
      await server.answer(conflict([draft("Theirs.", BOB)]));
      asked[0]?.choose(false);
      await save;
      expect(shown.at(-1)?.drafts.map((d) => d.after)).toEqual([text("Theirs.")]);
      const again = sync.reload();
      await server.answer(ok(published()));
      expect(await again).toBe(first);
      expect(shown.at(-1)).toBe(first);
    });

    it("gives the new state, not an older one, when the text matches what was loaded before an edit that has since been saved", async () => {
      const { server, sync, shown } = await setup(published());
      const first = shown[0];
      const save = sync.save([{ after: text("Mine.") }]);
      await server.answer(answers(entries([draft("Mine.")])));
      await save;
      const withMine = { ...published(), drafts: [draft("Mine.")] };
      const loading = sync.reload();
      await server.answer(ok(withMine));
      const now = await loading;
      expect(now).not.toBe(first);
      expect(now?.drafts.map((d) => d.after)).toEqual([text("Mine.")]);
      expect(shown.at(-1)).toBe(now);
    });

    it("shares a reload that waits in line behind a save, and still gives the state that came after the save", async () => {
      const { server, sync, shown } = await setup(published());
      void sync.save([{ after: text("Mine.") }]);
      const loading = sync.load();
      const reloading = sync.reload();
      const another = sync.reload();
      await server.answer(answers(entries([draft("Mine.")])));
      await server.answer(ok({ ...published(), drafts: [draft("Mine.")] }));
      const [one, two] = [await reloading, await another];
      expect(await loading).toBe(true);
      expect(server.calls.filter((c) => c === "GET /api/state")).toHaveLength(2);
      expect(one).toBe(two);
      expect(one?.drafts.map((d) => d.after)).toEqual([text("Mine.")]);
      expect(shown.at(-1)).toBe(one);
    });
  });
});

describe("asking a question", () => {
  it("waits for the edits made before it, and holds up none made after it", async () => {
    const { server, sync } = await setup();
    const before = sync.save(saveRule("a"));
    const asking = sync.ask("/api/preview", { drafts: [] });
    await flush();
    expect(server.calls.slice(1)).toEqual(["POST /api/drafts"]);
    await server.answer(saved("a"));
    await before;
    const after = sync.save(saveRule("b"));
    await flush();
    expect(server.calls.slice(1)).toEqual(["POST /api/drafts", "POST /api/preview", "POST /api/drafts"]);
    await server.answer(new Response(JSON.stringify({ sources: [] })));
    expect(await asking).toEqual({ sources: [] });
    await server.answer(saved("b"));
    expect(await after).toBe(true);
  });

  it("waits for the edits before it also when it has no body, which makes it a GET", async () => {
    const { server, sync } = await setup();
    const before = sync.save(saveRule("a"));
    const asking = sync.ask("/api/drafts");
    await server.answer(saved("a"));
    await before;
    await flush();
    expect(server.calls.slice(1)).toEqual(["POST /api/drafts", "GET /api/drafts"]);
    await server.answer(new Response(JSON.stringify({ layers: [] })));
    expect(await asking).toEqual({ layers: [] });
  });

  it("throws the server's error with its code, and shows nothing itself", async () => {
    const { server, sync, errors } = await setup();
    const asking = sync.ask("/api/preview", {}).catch((e: unknown) => e);
    await server.answer(new Response(JSON.stringify({ error: "Someone published", code: "PUBLISHED_SINCE" }), { status: 409 }));
    expect(await asking).toMatchObject({ message: "Someone published", status: 409, code: "PUBLISHED_SINCE" });
    expect(errors).toEqual([]);
  });

  it("asks to reload the page when the server doesn't know the question yet", async () => {
    const { server, sync } = await setup();
    const asking = sync.ask("/api/preview", {}).catch((e: unknown) => e);
    await server.answer(failure(404, "Not found"));
    expect(await asking).toMatchObject({ message: expect.stringContaining("Reload this page") as string, status: 404 });
  });
});

describe("reloading", () => {
  it("gives the very same state when nothing is new, so nothing is worked out again", async () => {
    const { server, sync, shown } = await setup(state("a"));
    const again = sync.reload();
    await server.answer(ok(state("a")));
    expect(await again).toBe(shown[0]);
    expect(shown.at(-1)).toBe(shown[0]);
  });

  it("gives the new state, also when it says what an earlier one did before an edit", async () => {
    const { server, sync, shown } = await setup(state());
    const save = sync.save(saveRule("a"));
    await server.answer(saved("a"));
    await save;
    const again = sync.reload();
    await server.answer(ok(state()));
    expect((await again)?.drafts).toEqual([]);
    expect(shown.at(-1)?.drafts).toEqual([]);
  });

  it("gives null when it fails, and shows no error", async () => {
    const { server, sync, errors } = await setup();
    const again = sync.reload();
    await server.answer(failure(500, "The database is down"));
    expect([await again, errors]).toEqual([null, []]);
  });
});
