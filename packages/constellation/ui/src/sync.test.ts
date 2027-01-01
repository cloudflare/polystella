import { describe, expect, it } from "vitest";
import { type Entity, applyChanges, scopeKey, toEntities, toWorkspace } from "../../src/index.js";
import { markOf } from "../../src/marks.js";
import type { ConstellationOverview, EntriesAnswer } from "../../src/server/handler.js";
import type { LayerGlossary } from "../../src/server/overview.js";
import type { PlacedDraft } from "../../src/server/store.js";
import { GLOBAL, project, rule, workspace } from "../../tests/fixtures.js";
import { draftCount, glossaryOf } from "./layers";
import { type DraftItem, type Screen, type SeenItem, UNSAVED, createSync, partKey } from "./sync";

const LAYER = scopeKey(GLOBAL);
/** 16 hex digits, as the database gives a draft, but the same for the same text. */
const versionOf = (text: string): string =>
  [...text]
    .reduce((sum, c) => (sum * 31n + BigInt(c.codePointAt(0) ?? 0)) % 2n ** 64n, 7n)
    .toString(16)
    .padStart(16, "0");

const draftOf = (id: string): PlacedDraft => ({
  id,
  ref: `rule:${id}`,
  scope: GLOBAL,
  before: null,
  after: { kind: "rule", value: rule(id, id, GLOBAL, id) },
  by: "inger@example.com",
  at: "",
  version: versionOf(id),
  stored: 1,
});

/** What the server holds: the published workspace and the drafts, all in Global. */
interface World {
  workspace: ReturnType<typeof workspace>;
  drafts: PlacedDraft[];
  publish: number;
}
const state = (...drafts: string[]): World => ({ workspace: workspace(), drafts: drafts.map(draftOf), publish: 1 });

const markIn = (w: World) => ({ drafts: w.drafts.length, mark: markOf(w.drafts.map((d) => d.version)) });
const overviewOf = (w: World): ConstellationOverview => ({
  me: { email: "inger@example.com", name: "Inger", grants: [], admin: true },
  workspace: toWorkspace([]),
  drafts: [],
  publish: w.publish,
  layers: w.drafts.length > 0 ? { [LAYER]: markIn(w) } : {},
  sourcesWithEntries: [],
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
const glossary = (w: World): LayerGlossary => ({
  publish: w.publish,
  layers: { [LAYER]: markIn(w) },
  entries: toEntities(w.workspace).map((entity, position) => ({ position, entity })),
  drafts: w.drafts,
});

const saveRule = (id: string): DraftItem[] => [{ after: { kind: "rule", value: rule(id, id, GLOBAL, id) } }];
/** What the server answers for entries: their drafts, and what's published of those without one. */
const entries = (drafts: PlacedDraft[], gone: EntriesAnswer["gone"] = []): EntriesAnswer => ({
  drafts,
  gone,
  publish: 1,
  // `setup` fills these in as if nobody else changed anything, unless a test does.
  layers: {},
  sourcesWithEntries: {},
});
const saved = (id: string) => new Response(JSON.stringify(entries([draftOf(id)])));
const noConflict = () => Promise.reject(new Error("Nothing conflicts here"));
const ok = (body: object) => new Response(JSON.stringify(body));
const failure = (status: number, error: string) => new Response(JSON.stringify({ error }), { status });
const failNow = (): never => {
  throw new Error("Nothing was shown");
};
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A fetch whose requests stay open until the test answers them, oldest first. */
function stubServer() {
  const calls: string[] = [];
  const bodies: unknown[] = [];
  const signals: (AbortSignal | null | undefined)[] = [];
  const open: ((answer: Response | Error) => void)[] = [];
  const fetch = (path: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${path.replace(/[?].*/, "")}`);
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
  /** Answers a load with what the server holds: the overview, and the glossary if it's asked for. */
  const reload = async (w: World) => {
    await answer(ok(overviewOf(w)));
    if (calls.at(-1) === "GET /api/glossary" && open.length > 0) await answer(ok(glossary(w)));
  };
  return { calls, bodies, signals, fetch, answer, reload };
}

async function setup(initial = state(), slow?: Promise<Response>) {
  const server = stubServer();
  const shown: Screen[] = [];
  const errors: string[] = [];
  /** Conflicts waiting for a choice, oldest first. */
  const asked: { items: SeenItem[]; now: EntriesAnswer; choose: (mine: boolean) => void }[] = [];
  const decide = (items: SeenItem[], now: EntriesAnswer) => new Promise<boolean>((choose) => asked.push({ items, now, choose }));
  /** Gives a save's answer the mark the layer has when nobody else changed anything. */
  const fetch = async (path: string, init?: RequestInit) => {
    const response = await (path === "/slow" && slow ? slow : server.fetch(path, init));
    if (path !== "/api/drafts" || (!response.ok && response.status !== 409)) return response;
    const body = (await response.json()) as EntriesAnswer;
    const had = shown.at(-1)?.kept.layers.get(LAYER)?.drafts ?? [];
    if (body.drafts && Object.keys(body.layers).length === 0) {
      const refs = [...body.drafts, ...body.gone].map((e) => e.ref);
      const versions = [...had.filter((d) => !refs.includes(d.ref)), ...body.drafts].map((d) => d.version);
      body.layers = { [LAYER]: { drafts: versions.length, mark: markOf(versions) } };
    }
    return new Response(JSON.stringify(body), { status: response.status });
  };
  const sync = createSync({ fetch, show: (s) => shown.push(s), fail: (m) => errors.push(m), decide });
  sync.open([[LAYER]]);
  const loaded = sync.load();
  await server.reload(initial);
  await loaded;
  for (const list of [server.calls, server.bodies, server.signals]) list.length = 0;
  const now = () => {
    const last = shown.at(-1);
    return last && glossaryOf(last.kept, [LAYER], last.edits);
  };
  const shownDrafts = () => now()?.drafts.map((d) => d.ref);
  const shownVersions = () => now()?.drafts.map((d) => d.version);
  const shownTexts = () => {
    const last = now();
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
    expect(server.calls).toEqual(["POST /api/drafts"]);
    expect(shownDrafts()).toEqual(["rule:a", "rule:b"]);
    await server.answer(saved("a"));
    expect(server.calls).toHaveLength(2);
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
    expect(shownVersions()).toEqual([versionOf("a")]);
  });

  it("puts back the drafts from before a failed save, even when the reload after it fails too", async () => {
    const { server, sync, errors, shownDrafts } = await setup();
    const save = sync.save(saveRule("a"));
    expect(shownDrafts()).toEqual(["rule:a"]);
    await server.answer(failure(400, "rule.category is too long"));
    expect(await save).toBe(false);
    expect(shownDrafts()).toEqual([]);
    await server.answer(new TypeError("Failed to fetch"));
    expect(server.calls).toEqual(["POST /api/drafts", "GET /api/overview"]);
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
    expect(server.calls.at(-1)).toBe("GET /api/overview");
    await server.reload(state());
    expect(shownDrafts()).toEqual(["rule:b"]);
    await server.answer(saved("b"));
    await next;
    expect(server.calls).toEqual(["POST /api/drafts", "GET /api/overview", "POST /api/drafts"]);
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
    await server.reload(state("b"));
    expect(server.calls).toEqual(["POST /api/drafts", "POST /api/drafts", "GET /api/overview"]);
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
    await server.reload(state("a"));
    expect(await Promise.all(reloads)).toEqual([true, true]);
    expect(server.calls).toEqual(["POST /api/drafts", "GET /api/overview"]);
  });

  it("saves an edit made during a slow request beside the line, and reloads after both without losing it", async () => {
    // The slow request is answered by hand, so it can end after a request sent later.
    let endSlow!: (answer: Response) => void;
    const slow = new Promise<Response>((resolve) => (endSlow = resolve));
    const { server, sync, errors, shownDrafts } = await setup(state(), slow);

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
    expect(server.calls).toEqual(["POST /api/drafts", "POST /api/drafts"]);
    expect(shownDrafts()).toEqual(["rule:a", "rule:b"]);
    await server.answer(saved("b"));
    await second;
    expect(server.calls.at(-1)).toBe("GET /api/overview");
    await server.reload(state("a", "b"));
    expect(server.calls).toHaveLength(3);
    expect(shownDrafts()).toEqual(["rule:a", "rule:b"]);
    expect(errors).toEqual([]);
  });

  it("throws the error of a request beside the line instead of showing it, and reloads", async () => {
    const { server, sync, errors } = await setup();
    const refetch = sync.aside("/api/model-prices/refresh", {}).catch((e: unknown) => e);
    await server.answer(failure(429, "Prices were just updated. Try again in 40 seconds."));
    expect(await refetch).toMatchObject({ message: "Prices were just updated. Try again in 40 seconds.", status: 429 });
    await flush();
    expect(server.calls.at(-1)).toBe("GET /api/overview");
    expect(errors).toEqual([]);
  });

  it("reads beside the line without reloading, and reloads after throwing a failed read's error", async () => {
    const { server, sync, errors } = await setup();
    const save = sync.save(saveRule("a"));
    await flush();
    const opened = sync.read("/api/requests/r1");
    await flush();
    expect(server.calls).toEqual(["POST /api/drafts", "GET /api/requests/r1"]);
    await server.answer(saved("a"));
    await save;
    await server.answer(new Response(JSON.stringify({ id: "r1", changes: [] })));
    expect(await opened).toEqual({ id: "r1", changes: [] });
    await flush();
    expect(server.calls).toHaveLength(2);

    const closed = sync.read("/api/requests/r1").catch((e: unknown) => e);
    await server.answer(failure(409, "This request is already closed"));
    expect(await closed).toMatchObject({ message: "This request is already closed", status: 409 });
    await flush();
    expect(server.calls.at(-1)).toBe("GET /api/overview");
    expect(errors).toEqual([]);
  });

  it("gives a failed write's error to its own handler instead of showing it, and still reloads", async () => {
    const { server, sync, errors } = await setup();
    const own: string[] = [];
    const approved = sync.write("/api/requests/r1/approve", {}, (message) => own.push(message));
    await server.answer(failure(409, "This request is already closed"));
    expect(await approved).toBeNull();
    await flush();
    expect(server.calls.at(-1)).toBe("GET /api/overview");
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
    expect(server.calls).toEqual(["POST /api/model-prices/refresh", "POST /api/drafts"]);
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
    version: versionOf(`of ${instruction}`),
  });
  const published = () => ({ ...state(), workspace: workspace({ rules: [rule("a", "a", GLOBAL, "Published.")] }) });
  const answers = (now: EntriesAnswer, status = 200) =>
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
    expect(server.bodies.map(seenIn)).toEqual([[text("Published.")], [text("Older.")], [text("Two.")], [null, null]]);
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
    expect(server.bodies.map(seenIn)).toEqual([[text("Published.")], [text("One.")], [text("One.")]]);
    expect(asked).toEqual([]);
  });

  it("isn't a conflict with yourself when a form saves again before its earlier saves are answered", async () => {
    const { server, sync, asked } = await setup(published());
    const base = text("Published.");
    const saves = ["One. ", "Two.", "Three."].map((t) => sync.save([{ after: text(t), base }]));
    for (const t of ["One.", "Two.", "Three."]) await server.answer(answers(entries([draft(t)])));
    expect(await Promise.all(saves)).toEqual([true, true, true]);
    expect(server.bodies.map(seenIn)).toEqual([[base], [text("One.")], [text("Two.")]]);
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
    expect(server.bodies.slice(0, 2).map(seenIn)).toEqual([[text("Published.")], [text("Published.")]]);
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
    expect(server.bodies.map(seenIn)).toEqual([[text("Published.")], [text("Theirs.")], [text("Theirs again.")]]);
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
    expect(server.calls).toHaveLength(1);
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
    expect(server.calls).toHaveLength(1);
    asked[0]?.choose(false);
    expect(await first).toBe(false);
    await server.answer(conflict([draft("Theirs.", BOB)]));
    expect(seenIn(server.bodies[1])).toEqual([text("Published.")]);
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
    expect(seenIn(server.bodies[1])).toEqual([text("Theirs."), null]);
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
    expect(server.calls).toEqual(["POST /api/drafts", "POST /api/drafts", "GET /api/overview"]);
    await server.reload({ ...published(), drafts: [draft("Theirs.", BOB)] });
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
    expect(server.bodies.slice(0, 3).map(seenIn)).toEqual([[text("Published.")], [text("One.")], [text("One.")]]);
  });

  it("holds a write and a send behind a choice, and runs them after the save went through", async () => {
    const { server, sync, asked } = await setup(published());
    const save = sync.save([{ after: text("Mine.") }]);
    await server.answer(conflict([draft("Theirs.", BOB)]));
    const publishing = sync.write("/api/publish", {});
    const sending = sync.send("/api/import", {});
    await flush();
    expect(server.calls).toHaveLength(1);
    asked[0]?.choose(true);
    await server.answer(answers(entries([draft("Mine.")])));
    await save;
    await server.reload(published());
    await publishing;
    await server.answer(new Response("{}"));
    await sending;
    // The publish says the glossary on screen is out of date.
    expect(server.calls.slice(1)).toEqual([
      "POST /api/drafts",
      "POST /api/publish",
      "GET /api/glossary",
      "POST /api/import",
      "GET /api/overview",
    ]);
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
      expect(seenIn(server.bodies[1])).toEqual([text("Theirs."), null]);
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
    expect(server.bodies.map(seenIn)).toEqual([[text("Published.")], [text("Mine.")]]);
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
      expect(server.calls).toEqual(["POST /api/drafts"]);
      asked[0]?.choose(true);
      await server.answer(answers(entries([draft("Mine.")])));
      expect(await save).toBe(true);
      expect(server.calls).toEqual(["POST /api/drafts", "POST /api/drafts", "POST /api/preview"]);
      await server.answer(preview());
      expect(await asking).toEqual({ sources: [] });
    });

    it("sends a question after a save the server refused", async () => {
      const { server, sync } = await setup(published());
      const refused = sync.save([{ after: text("Mine.") }]);
      const asking = sync.ask("/api/preview", {});
      await flush();
      expect(server.calls).toEqual(["POST /api/drafts"]);
      await server.answer(failure(400, "rule.instruction is too long"));
      expect(await refused).toBe(false);
      await flush();
      // The refusal also reloads the state; the question goes out beside it.
      expect(server.calls.slice(1).sort()).toEqual(["GET /api/overview", "POST /api/preview"]);
      for (const call of server.calls.slice(1)) await server.answer(call === "GET /api/overview" ? ok(overviewOf(published())) : preview());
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
      expect(server.calls).toEqual(["POST /api/drafts", "POST /api/preview"]);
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
      const { server, sync, asked, shown, shownTexts } = await setup(published());
      const first = shown[0]?.server;
      // A write answered another state, and a failed save merged what its conflict said.
      const writing = sync.write("/api/publish", {});
      await server.reload({ ...published(), drafts: [draft("Theirs.", BOB)] });
      await writing;
      expect(shown.at(-1)?.server).not.toBe(first);
      const reloading = sync.reload();
      await server.reload(published());
      expect(await reloading).toBe(first);
      expect(shown.at(-1)?.server).toBe(first);
      const save = sync.save([{ after: text("Mine.") }]);
      await server.answer(conflict([draft("Theirs.", BOB)]));
      asked[0]?.choose(false);
      await save;
      expect(shownTexts()).toEqual(["Theirs."]);
      const again = sync.reload();
      await server.reload(published());
      expect(await again).toBe(first);
      expect(shown.at(-1)?.server).toBe(first);
    });

    it("gives the new state, not an older one, when the text matches what was loaded before an edit that has since been saved", async () => {
      const { server, sync, shown, shownTexts } = await setup(published());
      const first = shown[0]?.server;
      const save = sync.save([{ after: text("Mine.") }]);
      await server.answer(answers(entries([draft("Mine.")])));
      await save;
      const withMine = { ...published(), drafts: [draft("Mine.")] };
      const loading = sync.reload();
      await server.reload(withMine);
      const now = await loading;
      expect(now).not.toBe(first);
      expect(shownTexts()).toEqual(["Mine."]);
      expect(shown.at(-1)?.server).toBe(now);
    });

    it("shares a reload that waits in line behind a save, and still gives the state that came after the save", async () => {
      const { server, sync, shown, shownTexts } = await setup(published());
      void sync.save([{ after: text("Mine.") }]);
      const loading = sync.load();
      const reloading = sync.reload();
      const another = sync.reload();
      await server.answer(answers(entries([draft("Mine.")])));
      await server.reload({ ...published(), drafts: [draft("Mine.")] });
      const [one, two] = [await reloading, await another];
      expect(await loading).toBe(true);
      expect(server.calls.filter((c) => c === "GET /api/overview")).toHaveLength(1);
      expect(one).toBe(two);
      expect(shownTexts()).toEqual(["Mine."]);
      expect(shown.at(-1)?.server).toBe(one);
    });
  });
});

describe("asking a question", () => {
  it("waits for the edits made before it, and holds up none made after it", async () => {
    const { server, sync } = await setup();
    const before = sync.save(saveRule("a"));
    const asking = sync.ask("/api/preview", { drafts: [] });
    await flush();
    expect(server.calls).toEqual(["POST /api/drafts"]);
    await server.answer(saved("a"));
    await before;
    const after = sync.save(saveRule("b"));
    await flush();
    expect(server.calls).toEqual(["POST /api/drafts", "POST /api/preview", "POST /api/drafts"]);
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
    expect(server.calls).toEqual(["POST /api/drafts", "GET /api/drafts"]);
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

describe("a method the server doesn't take", () => {
  const html = () => new Response("<h1>405</h1>", { status: 405, statusText: "Method Not Allowed" });
  const answers = [failure(405, "Method not allowed"), html()];
  const offersReload = expect.stringMatching(/Copy any text you haven't saved, then reload this page/) as string;

  it("offers a reload without saying why, for a question, a read and the first load", async () => {
    for (const ask of ["ask", "read", "aside"] as const) {
      const { server, sync } = await setup();
      const asking = sync[ask]("/api/drafts", {}).catch((e: unknown) => e);
      await server.answer(html());
      expect(await asking, ask).toMatchObject({ message: offersReload, status: 405 });
      expect(String(await asking), ask).not.toMatch(/being updated|from before/);
    }
    const { server, sync, errors } = await setup();
    const loading = sync.load();
    await server.answer(failure(405, "Method not allowed"));
    expect(await loading).toBe(false);
    expect(errors).toEqual([offersReload]);
  });

  it("sends a refused save only once, says it isn't saved and still sends the later ones", async () => {
    for (const answer of answers) {
      const { server, sync, errors } = await setup();
      const refused = sync.save(saveRule("a"));
      const later = sync.save(saveRule("b"));
      await server.answer(answer);
      // False keeps the form open with what the person typed.
      expect(await refused).toBe(false);
      await server.answer(saved("b"));
      expect(await later).toBe(true);
      await server.reload(state("b"));
      expect(server.calls.filter((call) => call.startsWith("POST"))).toEqual(["POST /api/drafts", "POST /api/drafts"]);
      expect(server.bodies.filter((body) => JSON.stringify(body)?.includes('"id":"a"'))).toHaveLength(1);
      expect(errors).toEqual([offersReload]);
      expect(sync.pending()).toBe(false);
    }
  });

  it("sends a refused write only once", async () => {
    const { server, sync, errors } = await setup();
    const writing = sync.write("/api/people", {});
    await server.answer(html());
    expect(await writing).toBeNull();
    await server.reload(state());
    expect(server.calls).toEqual(["POST /api/people", "GET /api/overview"]);
    expect(errors).toEqual([offersReload]);
  });
});

describe("reloading", () => {
  it("gives the very same state when nothing is new, so nothing is worked out again", async () => {
    const { server, sync, shown } = await setup(state("a"));
    const again = sync.reload();
    await server.reload(state("a"));
    expect(await again).toBe(shown[0]?.server);
    expect(shown.at(-1)?.server).toBe(shown[0]?.server);
    expect(shown.at(-1)?.kept).toBe(shown[0]?.kept);
  });

  it("gives the new state, also when it says what an earlier one did before an edit", async () => {
    const { server, sync, shownDrafts } = await setup(state());
    const save = sync.save(saveRule("a"));
    await server.answer(saved("a"));
    await save;
    const again = sync.reload();
    await server.reload(state());
    expect((await again)?.layers).toEqual({});
    expect(shownDrafts()).toEqual([]);
  });

  it("gives null when it fails, and shows no error", async () => {
    const { server, sync, errors } = await setup();
    const again = sync.reload();
    await server.answer(failure(500, "The database is down"));
    expect([await again, errors]).toEqual([null, []]);
  });
});

describe("one glossary at a time", () => {
  const JA = "shared:all:ja-JP";
  const DE = "shared:all:de-DE";
  const FR = "shared:all:fr-FR";
  const mark = (...texts: string[]) => ({ drafts: texts.length, mark: markOf(texts.map(versionOf)) });
  const overview = (publish = 1, layers: ConstellationOverview["layers"] = {}) => ok({ ...overviewOf(state()), publish, layers });
  /** A glossary whose layers hold no entries, and in the first one a draft for each text. */
  const answerFor = (layers: string[], publish = 1, ...texts: string[]) =>
    ok({
      publish,
      layers: Object.fromEntries(layers.map((layer, i) => [layer, i === 0 ? mark(...texts) : mark()])),
      entries: [],
      drafts: texts.map((t) => ({ ...draftOf(t), scope: { project: "shared", source: "all", locale: layers[0]?.split(":")[2] } })),
    } as LayerGlossary);

  /** A page that shows the paths it asks for, with the layers it wants. */
  function page(...parts: string[][]) {
    const server = stubServer();
    const paths: string[] = [];
    const shown: Screen[] = [];
    const errors: string[] = [];
    const sync = createSync({
      fetch: (path, init) => {
        paths.push(decodeURIComponent(path).replace("/api/glossary?", "").replaceAll("layer=", ""));
        // As a browser does when the page gives up on a request.
        return new Promise((resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
          server.fetch(path, init).then(resolve, reject);
        });
      },
      show: (s) => shown.push(s),
      fail: (m) => errors.push(m),
      decide: noConflict,
    });
    sync.open(parts);
    const isReady = (part: string[]) => part.every((key) => shown.at(-1)?.ready.has(key));
    const problem = (part: string[]) => shown.at(-1)?.problems.get(partKey(part))?.message;
    const refs = (part: string[]) => {
      const last = shown.at(-1);
      return last && glossaryOf(last.kept, part, last.edits).drafts.map((d) => d.ref);
    };
    return {
      projects: () => Object.keys(shown.at(-1)?.kept.overview.workspace.projects ?? {}),
      server,
      sync,
      paths,
      errors,
      isReady,
      problem,
      refs,
      shown,
    };
  }

  async function opened(...parts: string[][]) {
    const it = page(...parts);
    const loading = it.sync.load();
    await it.server.answer(overview());
    for (const part of parts) await it.server.answer(answerFor(part));
    await loading;
    expect(parts.every(it.isReady)).toBe(true);
    it.paths.length = 0;
    return it;
  }

  it("asks for the overview and the first glossary at the same time", async () => {
    const { server, sync, paths, isReady } = page([JA, LAYER]);
    const loading = sync.load();
    await flush();
    expect(paths).toEqual(["/api/overview", `${JA}&${LAYER}`]);
    await server.answer(overview());
    await server.answer(answerFor([JA, LAYER]));
    expect(await loading).toBe(true);
    expect([isReady([JA, LAYER]), paths.length]).toEqual([true, 2]);
  });

  it("loads only the layers it lacks, and none for a glossary it has", async () => {
    const { server, sync, paths, isReady } = await opened([JA, LAYER]);
    sync.open([[DE, LAYER]]);
    expect(isReady([DE, LAYER])).toBe(false);
    await flush();
    expect(paths).toEqual([DE]);
    await server.answer(answerFor([DE]));
    expect(isReady([DE, LAYER])).toBe(true);
    sync.open([[JA, LAYER]]);
    expect(isReady([JA, LAYER])).toBe(true);
    await flush();
    expect(paths).toHaveLength(1);
  });

  it("stops loading a glossary someone left, and never asks for one they only passed", async () => {
    const { server, sync, paths, isReady, problem } = await opened([LAYER]);
    sync.open([[JA, LAYER]]);
    await flush();
    sync.open([[DE, LAYER]]);
    sync.open([[FR, LAYER]]);
    await flush();
    expect(paths).toEqual([JA, FR]);
    // The answer nobody waits for any more is still open in the stub.
    await server.answer(answerFor([JA]));
    await server.answer(answerFor([FR]));
    expect([isReady([FR, LAYER]), problem([FR, LAYER])]).toEqual([true, undefined]);
  });

  it("sends a save between two languages, and keeps loading after it", async () => {
    const { server, sync, paths, isReady } = await opened([LAYER]);
    sync.open([JA, DE, FR].map((key) => [key, LAYER]));
    await flush();
    const save = sync.save(saveRule("a"));
    await server.answer(answerFor([JA]));
    expect(paths).toEqual([JA, "/api/drafts"]);
    expect([isReady([JA, LAYER]), isReady([DE, LAYER])]).toEqual([true, false]);
    await server.answer(ok({ ...entries([draftOf("a")]), layers: { [LAYER]: mark("a") } }));
    expect(await save).toBe(true);
    await server.answer(answerFor([DE]));
    await server.answer(answerFor([FR]));
    expect(paths).toEqual([JA, "/api/drafts", DE, FR]);
    expect(isReady([FR, LAYER])).toBe(true);
  });

  it("loads only the layer a save says someone else changed, and shows it as before until then", async () => {
    const { server, sync, paths, isReady, refs } = await opened([JA, LAYER]);
    const save = sync.save(saveRule("a"));
    await server.answer(ok({ ...entries([draftOf("a")]), layers: { [LAYER]: mark("a"), [JA]: mark("b") } }));
    expect(await save).toBe(true);
    expect(paths).toEqual(["/api/drafts", JA]);
    expect([isReady([JA, LAYER]), refs([JA, LAYER])]).toEqual([true, ["rule:a"]]);
    await server.answer(answerFor([JA], 1, "b"));
    expect(refs([JA, LAYER])?.toSorted()).toEqual(["rule:a", "rule:b"]);
    await flush();
    expect(paths).toHaveLength(2);
  });

  it("takes a save's missing mark for moved drafts as not said", async () => {
    const it = page([LAYER]);
    const loading = it.sync.load();
    const moved = { ...mark(), moved: "1:7" };
    await it.server.answer(overview(1, { [LAYER]: moved }));
    await it.server.answer(ok({ publish: 1, layers: { [LAYER]: moved }, entries: [], drafts: [] } as LayerGlossary));
    await loading;
    const save = it.sync.save(saveRule("a"));
    await it.server.answer(ok({ ...entries([draftOf("a")]), layers: { [LAYER]: mark("a") } }));
    await save;
    const again = it.sync.load(true);
    await it.server.answer(overview(1, { [LAYER]: { ...mark("a"), moved: "1:7" } }));
    await again;
    expect(it.paths.filter((path) => path === LAYER)).toHaveLength(1);
  });

  it("loads a layer once for an overview that says something else than the layer does, never round and round", async () => {
    const { server, sync, paths, refs } = await opened([LAYER]);
    const again = sync.load(true);
    // Read before a colleague's save, which the glossary already has.
    await server.answer(overview(1, { [LAYER]: mark("a") }));
    await server.answer(answerFor([LAYER], 1, "a", "b"));
    expect(await again).toBe(true);
    await flush();
    expect([paths, refs([LAYER])]).toEqual([
      ["/api/overview", LAYER],
      ["rule:a", "rule:b"],
    ]);
  });

  it("never shows a layer that is out of date as the glossary someone opens", async () => {
    const { server, sync, isReady, paths } = await opened([JA, LAYER]);
    sync.open([[LAYER]]);
    const again = sync.load(true);
    await server.answer(overview(1, { [JA]: mark("a") }));
    await again;
    expect(paths).toEqual(["/api/overview"]);
    sync.open([[JA, LAYER]]);
    expect(isReady([JA, LAYER])).toBe(false);
    await server.answer(answerFor([JA], 1, "a"));
    expect(isReady([JA, LAYER])).toBe(true);
  });

  it("says why a glossary couldn't be loaded, and loads it when asked again", async () => {
    const { server, sync, paths, errors, isReady, problem } = await opened([LAYER]);
    sync.open([
      [JA, LAYER],
      [DE, LAYER],
    ]);
    await server.answer(failure(500, "The database is down"));
    await server.answer(answerFor([DE]));
    expect([problem([JA, LAYER]), isReady([JA, LAYER]), isReady([DE, LAYER])]).toEqual(["The database is down", false, true]);
    expect([paths, errors]).toEqual([[JA, DE], []]);
    sync.retry();
    expect(problem([JA, LAYER])).toBeUndefined();
    await server.answer(answerFor([JA]));
    expect(isReady([JA, LAYER])).toBe(true);
  });

  it("changes nothing when loading again fails on coming back, and says so after a write", async () => {
    const { server, sync, errors, isReady, problem, refs } = await opened([LAYER]);
    const back = sync.load(true);
    await server.answer(overview(2, { [LAYER]: mark("a") }));
    await server.answer(new TypeError("Failed to fetch"));
    expect([await back, problem([LAYER]), refs([LAYER]), errors]).toEqual([false, undefined, [], []]);
    const publishing = sync.write("/api/publish", {});
    await server.answer(overview(2, { [LAYER]: mark("a") }));
    await server.answer(new TypeError("Failed to fetch"));
    expect(await publishing).not.toBeNull();
    // The publish went through, so its answer counts, and the entries from before stay with a word about it.
    expect([problem([LAYER]), isReady([LAYER]), errors]).toEqual(["Failed to fetch", true, []]);
    const again = sync.load(true);
    await server.answer(overview(2, { [LAYER]: mark("a") }));
    await server.answer(answerFor([LAYER], 2, "a"));
    expect([await again, problem([LAYER]), refs([LAYER])]).toEqual([true, undefined, ["rule:a"]]);
  });

  it("keeps the entries from before a publish when loading them again fails, counts the drafts it left, and settles on retry", async () => {
    const { server, sync, errors, shown, isReady, problem, refs } = await opened([LAYER]);
    const first = sync.load(true);
    await server.answer(overview(2, { [LAYER]: mark("a") }));
    await server.answer(answerFor([LAYER], 2, "a"));
    await first;
    expect([refs([LAYER]), draftCount(shown.at(-1)?.kept ?? failNow(), [])]).toEqual([["rule:a"], 1]);
    const publishing = sync.write("/api/publish", {});
    // The publish took the draft, and the glossary that shows it can't be loaded.
    await server.answer(overview(3));
    await server.answer(new TypeError("Failed to fetch"));
    expect(await publishing).not.toBeNull();
    expect([refs([LAYER]), problem([LAYER]), isReady([LAYER]), errors]).toEqual([["rule:a"], "Failed to fetch", true, []]);
    expect(draftCount(shown.at(-1)?.kept ?? failNow(), [])).toBe(0);
    sync.retry();
    await server.answer(answerFor([LAYER], 3));
    expect([refs([LAYER]), problem([LAYER]), isReady([LAYER])]).toEqual([[], undefined, true]);
    expect(draftCount(shown.at(-1)?.kept ?? failNow(), [])).toBe(0);
  });

  it("doesn't show a shared layer that is out of date under the name of another glossary", async () => {
    const { server, sync, isReady } = await opened([JA, LAYER], [DE, LAYER]);
    sync.open([[JA, LAYER]]);
    const again = sync.load(true);
    await server.answer(overview(1, { [LAYER]: mark("a") }));
    await server.answer(new TypeError("Failed to fetch"));
    expect(await again).toBe(false);
    const save = sync.save(saveRule("b"));
    await server.answer(ok({ ...entries([draftOf("b")]), layers: { [LAYER]: mark("a", "b") } }));
    await save;
    expect(isReady([JA, LAYER])).toBe(true);
    sync.open([[DE, LAYER]]);
    expect(isReady([DE, LAYER])).toBe(false);
    // The first of these was for the glossary someone left.
    await server.answer(answerFor([LAYER], 1, "a", "b"));
    await server.answer(answerFor([LAYER], 1, "a", "b"));
    expect(isReady([DE, LAYER])).toBe(true);
  });

  it("says so when someone published before a save and loading that fails", async () => {
    const { server, sync, paths, isReady, problem } = await opened([LAYER]);
    const save = sync.save(saveRule("a"));
    await server.answer(ok({ ...entries([draftOf("a")]), publish: 2, layers: { [LAYER]: mark("a") } }));
    expect(await save).toBe(true);
    await server.answer(overview(2, { [LAYER]: mark("a") }));
    await server.answer(new TypeError("Failed to fetch"));
    await server.answer(new TypeError("Failed to fetch"));
    await flush();
    expect([problem([LAYER]), isReady([LAYER]), paths]).toEqual(["Failed to fetch", true, ["/api/drafts", "/api/overview", LAYER, LAYER]]);
  });

  describe("a project that someone deleted while its glossary was on screen", () => {
    const BLOG = "blog:all:ja-JP";
    const withBlog = (publish = 1) =>
      ok({
        ...overviewOf(state()),
        publish,
        workspace: toWorkspace([{ kind: "project", value: project("blog", ["ja-JP"]) }]),
      });

    it("asks no more once the overview says it's gone, and says nothing is wrong", async () => {
      const { server, sync, paths, isReady, problem } = page([BLOG]);
      const loading = sync.load();
      await server.answer(withBlog());
      await server.answer(failure(404, "There's no project blog"));
      await server.answer(failure(404, "There's no project blog"));
      await server.answer(overview());
      expect(await loading).toBe(true);
      await flush();
      expect([paths, isReady([BLOG]), problem([BLOG])]).toEqual([["/api/overview", BLOG, BLOG, "/api/overview"], false, undefined]);
    });

    it("takes in that it's gone, and loads the shared list it was opened with, which wasn't there yet", async () => {
      const { server, sync, paths, isReady, problem, projects } = page([LAYER]);
      const loading = sync.load();
      await server.answer(withBlog());
      await server.answer(answerFor([LAYER], 1));
      await loading;
      expect(projects()).toEqual(["blog"]);
      sync.open([[BLOG, JA, LAYER]]);
      await flush();
      await server.answer(failure(404, "There's no project blog"));
      await server.answer(overview());
      await server.answer(answerFor([JA], 1));
      await flush();
      expect([projects(), problem([BLOG, JA, LAYER]), isReady([JA, LAYER])]).toEqual([[], undefined, true]);
      expect(paths.slice(-3)).toEqual([`${BLOG}&${JA}`, "/api/overview", JA]);
    });

    it("gives up with the server's words when the overview still lists it, and asks again only when told to", async () => {
      const { server, sync, paths, problem } = page([BLOG]);
      const loading = sync.load();
      await server.answer(withBlog());
      await server.answer(failure(404, "There's no project blog"));
      await server.answer(failure(404, "There's no project blog"));
      await server.answer(withBlog());
      await loading;
      await flush();
      expect(problem([BLOG])).toBe("There's no project blog");
      expect(paths).toHaveLength(4);
      sync.retry();
      await flush();
      expect(paths).toHaveLength(5);
    });
  });

  it("stops asking when the overview stays older than the layer, and says why", async () => {
    const { server, sync, paths, isReady, problem } = await opened([LAYER]);
    sync.open([[JA, LAYER]]);
    await flush();
    for (let i = 0; i < 12 && problem([JA, LAYER]) === undefined; i++) {
      await server.answer(paths.at(-1) === JA ? answerFor([JA], 2) : overview(1));
      await flush();
    }
    expect([problem([JA, LAYER]), isReady([JA, LAYER])]).toEqual([expect.stringMatching(/kept changing/), false]);
    expect(paths.length).toBeLessThan(10);
  });

  it("gives up with a message while people publish all the time", async () => {
    const { server, sync, paths, problem } = await opened([LAYER]);
    sync.open([[JA, LAYER]]);
    for (let publish = 2; publish < 40 && problem([JA, LAYER]) === undefined; publish++)
      await server.answer(publish % 2 ? overview(publish) : answerFor([JA, LAYER], publish));
    expect(problem([JA, LAYER])).toMatch(/kept changing/);
    expect(paths.length).toBeLessThan(10);
    await flush();
    expect(paths.length).toBeLessThan(10);
  });

  it("asks to reload the page when the server is older, also after a write that went through", async () => {
    const { server, sync, errors } = page([LAYER]);
    const loading = sync.load();
    await server.answer(failure(404, "Not found"));
    await server.answer(failure(404, "Not found"));
    expect(await loading).toBe(false);
    const it = await opened([LAYER]);
    const { publish: _publish, layers: _layers, ...old } = overviewOf(state());
    const publishing = it.sync.write("/api/publish", {});
    await it.server.answer(ok(old));
    expect(await publishing).not.toBeNull();
    expect([errors, it.errors]).toEqual(Array(2).fill([expect.stringContaining("Reload this page")]));
  });
});
