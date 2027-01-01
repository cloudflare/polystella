import { describe, expect, it } from "vitest";

import { type Entity, type Scope, applyChanges, entityRef, entityScope, layersFor, scopeKey, toEntities } from "../src/index.js";
import { sqlite } from "../src/node/index.js";
import type { ConstellationOverview } from "../src/server/handler.js";
import { type SqlDatabase, createConstellation, memorySnapshots } from "../src/server/index.js";
import { saveDraft } from "../src/server/store.js";
import type { DraftList } from "../src/server/drafts.js";
import { type Loaded, listLoader } from "../ui/src/draft-list.js";
import { draftCount, glossaryOf, toLoad } from "../ui/src/layers.js";
import { type Question, type Reply, put } from "../ui/src/preview.js";
import { type Screen, createSync, partKey } from "../ui/src/sync.js";
import {
  asSeenNow,
  at,
  change,
  hasEntries,
  inflection,
  marker,
  previewing,
  everything,
  fingerprintOf,
  project,
  randomFrom,
  rule,
  term,
  type EverythingAnswer,
} from "./fixtures.js";

const INGER = "inger@example.com";
const ROBERTA = "roberta@example.com";
const SEEDS = Number(process.env.SEEDS ?? 10);
const LONG = { timeout: Math.max(60_000, SEEDS * 1000) };
const STEPS = 25;
const LOCALES = ["de-DE", "ja-JP"];
const SHARED = "shared:all:";

/** Inger's page and Roberta's requests on one server, with ways to make something happen in the middle of Inger's. */
async function office() {
  const real = sqlite();
  let email = INGER;
  /** Runs before the read of the database with this number, during a request from the page. */
  let meanwhile: { before: number; run: () => Promise<unknown> } | null = null;
  /** Fails the first read after the next write, so that what was written can't be read for its answer. */
  let unread: { why: string; written: boolean } | null = null;
  const db: SqlDatabase = {
    async all(sql, params) {
      if (unread?.written) {
        const { why } = unread;
        unread = null;
        throw new Error(why);
      }
      if (meanwhile && meanwhile.before-- === 0) {
        const { run } = meanwhile;
        meanwhile = null;
        await run();
      }
      return real.all(sql, params);
    },
    async batch(statements) {
      const rows = await real.batch(statements);
      if (unread) unread.written = true;
      return rows;
    },
  };
  const server = previewing(createConstellation)({
    db,
    snapshots: memorySnapshots(),
    admins: [INGER, ROBERTA],
    identity: async () => ({ email }),
    formats: [{ id: "entities", label: "Entities", import: ({ content }: { content: string }) => JSON.parse(content) as Entity[] }],
    log: () => {},
  });
  const send = async (who: string, path: string, init?: RequestInit) => {
    const before = email;
    email = who;
    try {
      return await server.fetch(new Request(`https://constellation.test${path}`, init));
    } finally {
      email = before;
    }
  };
  // What the server's overview says, with every entry and draft beside it.
  const state = async () => ({
    ...((await (await send(ROBERTA, "/api/overview")).json()) as ConstellationOverview),
    ...(await everything(real)),
  });
  const roberta = async (path: string, body: unknown) => {
    const text = JSON.stringify(path === "/api/drafts" ? await asSeenNow(body, state) : body);
    return send(ROBERTA, path, { method: "POST", headers: { "content-type": "application/json" }, body: text });
  };

  const errors: string[] = [];
  const conflicts: Entity[] = [];
  const requests: string[] = [];
  const posts: string[] = [];
  let unanswered = 0;
  /** Answers instead of the server, when it says so. */
  let broken: ((path: string) => boolean) | null = null;
  /** Whether the person keeps the colleague's text when asked. */
  let keepsTheirs = () => false;
  let screen!: Screen;
  /** Called with each screen drawn, as a component's render is. */
  let drawn = (_screen: Screen) => {};
  /** Holds a request from the page back until the promise it answers is done. */
  let holds: (path: string) => Promise<void> | undefined = () => undefined;
  const sync = createSync({
    async fetch(path, init) {
      requests.push(path);
      if (init?.method === "POST") posts.push(path);
      const wait = holds(path);
      if (wait) await wait;
      if (broken?.(path)) {
        unanswered++;
        throw new TypeError("Failed to fetch");
      }
      init?.signal?.throwIfAborted();
      return send(INGER, path, init);
    },
    show: (s) => drawn((screen = s)),
    fail: (m) => errors.push(m),
    decide: async (_, now) => {
      conflicts.push(...now.drafts.flatMap((d) => d.after ?? []));
      return !keepsTheirs();
    },
  });
  /** Until nothing is on its way any more. */
  const quiet = async () => {
    for (let same = 0, seen = -1; same < 5; same = requests.length === seen ? same + 1 : 0) {
      seen = requests.length;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  };
  return {
    db: real,
    server,
    sync,
    state,
    roberta,
    errors,
    conflicts,
    requests,
    posts,
    unanswered: () => unanswered,
    quiet,
    screen: () => screen,
    during: (before: number, run: () => Promise<unknown>) => (meanwhile = { before, run }),
    nothingDuring: () => (meanwhile = null),
    failsAfterWriting: (why: string) => (unread = { why, written: false }),
    breaks: (when: ((path: string) => boolean) | null) => (broken = when),
    choosesTheirs: (when: () => boolean) => (keepsTheirs = when),
    watch: (render: (screen: Screen) => void) => (drawn = render),
    holds: (when: (path: string) => Promise<void> | undefined) => (holds = when),
  };
}
type Office = Awaited<ReturnType<typeof office>>;

const partOf = (view: Scope): string[] => layersFor(view).map(scopeKey);

/** What someone can read in these layers, as text, in order. */
function readable(workspace: EverythingAnswer["workspace"], drafts: EverythingAnswer["drafts"], layers: string[]): string {
  const here = (e: Entity | null): boolean => e !== null && layers.includes(scopeKey(entityScope(e)));
  const own = (e: Entity): boolean => e.kind !== "project" && e.kind !== "inflection";
  return JSON.stringify([
    workspace.projects,
    workspace.inflections,
    toEntities(workspace).filter((e) => own(e) && here(e)),
    toEntities(applyChanges(workspace, drafts)).filter((e) => own(e) && here(e)),
    drafts.filter((d) => layers.includes(scopeKey(d.scope))).map((d) => [d.ref, d.version, d.by]),
  ]);
}

/** Checks that the page shows exactly what the whole state does now. */
async function expectCurrent({ screen, state }: Office, parts: string[][], what: string): Promise<void> {
  const now = await state();
  const { server, kept, edits, ready, problems } = screen();
  expect([edits, problems.size], what).toEqual([[], 0]);
  for (const part of parts) {
    if (!part.every((key) => key.startsWith(SHARED) || Object.hasOwn(now.workspace.projects, key.split(":")[0] ?? ""))) continue;
    expect(
      part.filter((key) => !ready.has(key)),
      `${what}: loaded`,
    ).toEqual([]);
    const shown = glossaryOf(kept, part);
    expect(readable(shown.workspace, shown.drafts, part), `${what}: ${partKey(part)}`).toBe(readable(now.workspace, now.drafts, part));
  }
  const draft = applyChanges(now.workspace, now.drafts);
  expect(draftCount(kept, []), `${what}: count`).toBe(now.drafts.length);
  expect(server.drafts.map((d) => d.version)).toEqual(now.drafts.filter((d) => /^(project|inflection):/.test(d.ref)).map((d) => d.version));
  expect(server.sourcesWithEntries.toSorted(), what).toEqual(
    Object.values(draft.projects)
      .flatMap((p) => p.sources.filter((s) => hasEntries(draft, p.id, s.id)).map((s) => `${p.id}:${s.id}`))
      .toSorted(),
  );
  const { workspace: _w, drafts: _d, layers: _l, publish: _p, sourcesWithEntries: _s, ...rest } = server;
  const { workspace: _ws, drafts: _ds, layers: _nl, publish: _np, sourcesWithEntries: _ns, ...stateRest } = now as ConstellationOverview;
  expect({ ...rest, me: null, database: null }).toMatchObject({ ...stateRest, me: null, database: null });
}

describe("the page and the server", LONG, () => {
  it("shows what the whole state says, whatever people do and in the middle of any request", async () => {
    const seen = { switched: 0, meanwhile: 0, broken: 0, moved: 0, twice: 0 };
    const also = { removed: 0, hidden: 0, theirs: 0, projectGone: 0 };
    for (let seed = 1; seed <= SEEDS; seed++) {
      const page = await office();
      const { sync, roberta, db } = page;
      const random = randomFrom(seed * 6373);
      page.choosesTheirs(() => random(3) === 0 && !!++also.theirs);
      const pick = <T>(items: readonly T[]): T => items[random(items.length)] as T;
      let made = 0;
      const layer = (): Scope =>
        random(3) === 0
          ? at("shared", pick(["global", ...LOCALES]))
          : at(pick(["blog", "docs"]), pick(["global", ...LOCALES]), pick(["all", "all", "default", "mobile"]));
      const entry = (scope = layer(), id = `e${++made}`): Entity => {
        const text = `${pick(["Kit", "Cart", "Bag"])} ${++made}`;
        if (scope.locale === "global") return { kind: "rule", value: rule(id, `r${id}`, scope, text) };
        return id.startsWith("m")
          ? { kind: "marker", value: marker(id, scope, "terms", "Kit", "off") }
          : { kind: "term", value: term(id, scope, `Word ${id}`, text) };
      };
      const newProject = (id: string): Entity => ({
        kind: "project",
        value: project(id, LOCALES, {
          name: `${id} ${++made}`,
          sources: ["default", "mobile"].map((s) => ({ id: s, name: s })),
        }),
      });
      const save = (...entities: Entity[]) => roberta("/api/drafts", { items: entities.map((after) => ({ after })) });
      const publish = async (some: (index: number) => boolean = () => true) => {
        const drafts = (await page.state()).drafts.filter((_draft, i) => some(i));
        if (drafts.length > 0) await roberta("/api/publish", { drafts, note: "" });
      };
      await save(newProject("blog"), newProject("docs"));
      await publish();
      await save(...Array.from({ length: 25 }, () => entry()), entry(at("blog", "ja-JP"), "m1"));
      await publish(() => random(3) > 0);

      // What the page shows, so a colleague often changes what the page is about to save.
      let shownNow: Entity[] = [];
      let lately = "";
      const someone = async () => {
        const { workspace, drafts } = await page.state();
        const all = toEntities(applyChanges(workspace, drafts));
        const own = all.filter((e) => e.kind === "rule" || e.kind === "term");
        const changed = random(2) === 0 && shownNow.length > 0 ? pick(shownNow) : pick(own);
        lately = entityRef(changed);
        const again = (e: Entity): Entity => ("id" in e.value ? entry(entityScope(e), e.value.id) : e);
        const acts: (() => Promise<unknown>)[] = [
          () => save(entry(), entry()),
          () => save(again(changed)),
          () => roberta("/api/drafts", { items: [{ ref: entityRef(changed), after: null }] }),
          () => save(newProject(pick(["blog", "docs"]))),
          () => save({ kind: "inflection", value: inflection("en", { suffixes: [["", `s${++made}`]] }) }),
          async () => drafts.length > 0 && roberta("/api/drafts/discard", { drafts: [pick(drafts)] }),
          () => publish(() => random(2) > 0),
          () => publish(),
          // A project that goes, with the entries it leaves behind.
          async () => {
            await roberta("/api/drafts", { items: [{ ref: `project:${pick(["blog", "docs"])}`, after: null }] });
            await publish();
            also.projectGone++;
          },
          // What an approval can leave behind: a waiting draft in another layer than its published entry.
          async () => {
            const before = toEntities(workspace).find((e) => e.kind === "term" && !drafts.some((d) => d.ref === entityRef(e)));
            if (before?.kind !== "term") return;
            const after = entry(at(pick(["blog", "docs"]), pick(LOCALES)), before.value.id);
            await db.batch([saveDraft({ ...change(before, after), by: ROBERTA, at: new Date().toISOString() })]);
            seen.moved++;
          },
        ];
        await (random(3) === 0 ? acts[1] : pick(acts))?.();
      };

      let parts: string[][] = [];
      const open = () => {
        const view = layer();
        // All languages of a glossary, one after another, or one of it.
        parts = random(4) === 0 ? LOCALES.map((locale) => partOf({ ...view, locale })) : [partOf(view)];
        sync.open(parts);
        seen.switched++;
      };
      open();
      await sync.load();
      await page.quiet();
      await expectCurrent(page, parts, `seed ${seed}, opened`);

      let listed = { list: JSON.stringify(await sync.ask("/api/drafts")), overview: page.screen().kept.overview };
      for (let step = 1; step <= STEPS; step++) {
        const what = `seed ${seed}, step ${step}`;
        const before = page.requests.length;
        const [unanswered, told] = [page.unanswered(), page.errors.length];
        const shown = page.screen();
        const visible = glossaryOf(shown.kept, parts.flat());
        const editable = toEntities(applyChanges(visible.workspace, visible.drafts)).filter((e) => e.kind === "rule" || e.kind === "term");
        const mine = (): Entity => {
          const old =
            random(3) > 0 && editable.length > 0
              ? ((random(2) ? editable.find((e) => entityRef(e) === lately) : undefined) ?? pick(editable))
              : null;
          return old && "id" in old.value
            ? entry(entityScope(old), old.value.id)
            : entry(at(...(pick(parts.flat()).split(":") as [string, string, string])));
        };
        shownNow = editable;
        const together = random(3) === 0;
        if (together) {
          page.during(random(25), someone);
          seen.meanwhile++;
        } else if (random(2) === 0) await someone();
        const fails = random(6) === 0;
        if (fails) {
          const bad = pick(["/api/glossary", "/api/overview", "/api/drafts"]);
          page.breaks((path) => path.startsWith(bad));
          seen.broken++;
        }

        const act = random(10);
        let onlyLooked = false;
        if (act < 2) open();
        else if (act < 4) {
          // Two at once, sometimes with a switch before they're answered.
          const saves = [sync.save([{ after: mine() }]), ...(random(2) ? [sync.save([{ after: mine() }])] : [])];
          if (random(3) === 0) open();
          await Promise.all(saves);
        } else if (act === 4) {
          const { drafts } = await page.state();
          if (drafts.length > 0) await sync.write("/api/publish", { drafts: drafts.filter(() => random(2) > 0).slice(0, 5), note: "" });
        } else if (act === 5) {
          const { drafts } = await page.state();
          if (drafts.length > 0) await sync.write("/api/drafts/discard", { drafts: [pick(drafts)] });
        } else if (act === 7 && editable.length > 0) {
          // Deleting what is published, or what only has a draft.
          const gone = pick(editable);
          also.removed++;
          await sync.save([{ ref: entityRef(gone), after: null }]);
        } else if (act === 8) {
          also.hidden++;
          await Promise.all([sync.save([{ after: mine() }], { hidden: true }), sync.save([{ after: mine() }])]);
        } else {
          onlyLooked = true;
          await sync.load(true);
        }
        await page.quiet();
        page.nothingDuring();
        page.breaks(null);
        expect(page.requests.length - before, `${what}: requests`).toBeLessThan(30);
        expect(sync.pending()).toBe(false);
        // Nothing stays old without a word, unless nobody asked for the load that failed, or its save said why already.
        const { kept: left, problems } = page.screen();
        const silent = parts.filter((part) => !problems.has(partKey(part)) && toLoad(left, part).length > 0);
        if (page.unanswered() === unanswered || !(onlyLooked || page.errors.length > told)) expect(silent, `${what}: old`).toEqual([]);

        // Coming back to the tab is all it takes, after anything.
        sync.retry();
        await page.quiet();
        const from = page.requests.length;
        expect(await sync.load(true), what).toBe(true);
        await page.quiet();
        await expectCurrent(page, parts, what);
        // And once more loads nothing but the overview, and draws the same.
        const { kept } = page.screen();
        const once = page.requests.length;
        await sync.load(true);
        await page.quiet();
        expect(page.requests.slice(once), what).toEqual(["/api/overview"]);
        expect(page.screen().kept).toBe(kept);
        if (once - from > 1) seen.twice++;
        // The publish window loads its list again only when the overview changed.
        const list = JSON.stringify(await sync.ask("/api/drafts"));
        if (list !== listed.list) expect(kept.overview, `${what}: list`).not.toBe(listed.overview);
        listed = { list, overview: kept.overview };
      }
    }
    expect(Math.min(...Object.values(seen))).toBeGreaterThan(SEEDS / 2);
    // A person keeping the colleague's text is the rarest: about one in seven seeds.
    expect(Math.min(...Object.values(also))).toBeGreaterThanOrEqual(SEEDS / 10);
  });
});

/**
 * The publish window's preview as `usePreview` runs it: a question is asked again when its body, the overview or the list changes,
 * or after `retry`, and a 409 reloads what the window is made from. `mode` is what the window reloads: the list, or the overview.
 */
function previewWindow(page: Office, mode: "list" | "overview", bodyOf: (list: DraftList | null) => object | null) {
  let loaded: Loaded = { list: null, error: null };
  const load = listLoader(page.sync.ask, (now) => ((loaded = now), render()));
  // The dialog reloads the overview too, since names and rights come from it.
  const catchUp = async () => {
    const now = await load();
    void page.sync.reload();
    return now;
  };
  const reloaded: { body: string | null } = { body: null };
  const asked: string[] = [];
  type Asked = { question: Question; reply: Reply<unknown> | null; inputs: unknown[] };
  let current = null as Asked | null;
  let stop = () => {};
  let attempt = 0;
  let lastServer: unknown = null;
  function render() {
    const { server } = page.screen();
    if (server !== lastServer) void load();
    lastServer = server;
    const body = bodyOf(loaded.list);
    const state = mode === "list" ? loaded.list : server;
    const inputs = [JSON.stringify(body), server, state, attempt];
    if (current && inputs.every((x, i) => x === current?.inputs[i])) return;
    stop();
    current = null;
    if (body === null || state === null) return;
    const question: Question = { body };
    const now: Asked = { question, reply: null, inputs };
    current = now;
    stop = put(
      question,
      {
        delay: 0,
        ask: (b, signal) => (asked.push(JSON.stringify(b)), page.sync.ask("/api/preview", b, signal)),
        state,
        reload: mode === "list" ? catchUp : page.sync.reload,
        reloaded,
      },
      (reply) => {
        now.reply = reply;
      },
    );
  }
  page.watch(render);
  render();
  return {
    asked,
    retry: () => (attempt++, render()),
    reply: () => current?.reply ?? null,
    list: () => loaded.list,
  };
}

describe("a save that went through before its answer failed", () => {
  const word = (): Entity => ({ kind: "rule", value: rule("a", "a", at("shared", "global"), "Be warm.") });

  it.each(["D1_ERROR: database or disk is full: SQLITE_FULL", "D1_ERROR: Network connection lost."])(
    "is sent once, and then shown as saved, without a word that it's lost: %s",
    async (why) => {
      const page = await office();
      // So that Roberta's first visit doesn't count as a change later.
      await page.state();
      await page.sync.load();
      page.sync.open([partOf(at("shared", "global"))]);
      await page.quiet();
      const saves: [path: string, save: () => Promise<unknown>, stored: () => Promise<unknown>][] = [
        ["/api/drafts", () => page.sync.save([{ after: word() }]), async () => (await page.state()).drafts.map((d) => d.ref)],
        [
          "/api/publish",
          async () => {
            const drafts = (await page.state()).drafts.map(({ ref, version }) => ({ ref, version }));
            const body = { drafts, fingerprint: await fingerprintOf(page.server, drafts), note: "" };
            page.failsAfterWriting(why);
            return page.sync.write("/api/publish", body);
          },
          async () => (await page.state()).workspace.rules.map((r) => r.id),
        ],
        [
          "/api/people",
          () => page.sync.write("/api/people", { email: "new@example.com", name: "New", grants: [] }),
          async () => (await page.state()).people.filter((p) => p.name === "New").map((p) => p.name),
        ],
      ];
      for (const [path, save, stored] of saves) {
        page.posts.length = 0;
        if (path !== "/api/publish") page.failsAfterWriting(why);
        expect(await save(), path).toBeFalsy();
        await page.quiet();
        expect(page.posts, path).toEqual([path]);
        expect(page.requests.at(-1), path).toMatch(/^\/api\/(overview|glossary)/);
        expect(page.errors.splice(0), path).toEqual(["Something went wrong"]);
        expect(await stored(), path).toHaveLength(1);
        await expectCurrent(page, [partOf(at("shared", "global"))], path);
      }
    },
  );
});

describe("the publish window's preview after a 409", LONG, () => {
  const versionsIn = (list: DraftList | null) => ({
    drafts: (list?.layers ?? []).flatMap((l) => l.drafts).map(([ref, version]) => ({ ref, version })),
  });
  const aRule = (id: string, text = "x"): Entity => ({ kind: "rule", value: rule(id, id, at("shared", "global"), text) });

  async function opened() {
    const page = await office();
    await page.roberta("/api/drafts", { items: [{ after: aRule("a") }] });
    page.sync.open([["shared:all:global"]]);
    await page.sync.load();
    await page.quiet();
    return { page, versionOf: async () => (await page.state()).drafts.find((d) => d.ref === "rule:a")?.version ?? "" };
  }
  const count = (page: Office, path: string) => page.requests.filter((r) => r === path).length;

  it.each(["list", "overview"] as const)(
    "asks again with what it reloaded, once, when the drafts it asked about changed (%s)",
    async (mode) => {
      const { page, versionOf } = await opened();
      const window = previewWindow(page, mode, versionsIn);
      await page.quiet();
      const first = await versionOf();
      expect(window.reply(), "first answer").toMatchObject({ answer: expect.anything() });
      // Someone saves again while the window is open. Its list is old until it reloads.
      await page.roberta("/api/drafts", { items: [{ after: aRule("a", "y") }] });
      const overviews = count(page, "/api/overview");
      window.retry();
      await page.quiet();
      const second = await versionOf();
      expect(second).not.toBe(first);
      expect(window.asked.map((b) => JSON.parse(b).drafts[0].version)).toEqual([first, first, second]);
      expect(window.reply()).toMatchObject({ answer: expect.anything() });
      expect(count(page, "/api/overview") - overviews).toBeLessThanOrEqual(2);
    },
  );

  it.each(["list", "overview"] as const)("ends in an error after one reload when the body it asks with stays old (%s)", async (mode) => {
    const { page, versionOf } = await opened();
    const stale = { drafts: [{ ref: "rule:a", version: await versionOf() }] };
    const window = previewWindow(page, mode, (list) => (list ? stale : null));
    await page.quiet();
    await page.roberta("/api/drafts", { items: [{ after: aRule("a", "y") }] });
    const overviews = count(page, "/api/overview");
    window.retry();
    await page.quiet();
    expect(window.reply()).toMatchObject({ error: expect.objectContaining({ status: 409 }) });
    expect(window.asked).toHaveLength(3);
    expect(count(page, "/api/overview") - overviews).toBeLessThanOrEqual(2);
    // And the next time it asks, which it may do again after a reload.
    window.retry();
    await page.quiet();
    expect(window.reply()).toMatchObject({ error: expect.objectContaining({ status: 409 }) });
    expect(window.asked.length).toBeLessThanOrEqual(6);
  });

  it.each(["list", "overview"] as const)("ends in an error after one look when nothing changed (%s)", async (mode) => {
    const { page } = await opened();
    const window = previewWindow(page, mode, (list) => (list ? { drafts: [{ ref: "rule:a", version: "made up" }] } : null));
    await page.quiet();
    expect(window.reply()).toMatchObject({ error: expect.objectContaining({ status: 409 }) });
    expect(window.asked).toHaveLength(1);
  });

  it.each([
    ["the glossary of the open layers fails", "/api/glossary", "overview"],
    ["the overview fails", "/api/overview", "overview"],
    ["the list fails", "/api/drafts", "list"],
  ] as const)("ends in an error, with no loop, when what it reloads fails: %s", async (_what, path, mode) => {
    const { page, versionOf } = await opened();
    const stale = { drafts: [{ ref: "rule:a", version: await versionOf() }] };
    const window = previewWindow(page, mode, (list) => (list ? stale : null));
    await page.quiet();
    await page.roberta("/api/drafts", { items: [{ after: aRule("a", "y") }] });
    page.breaks((asked) => asked.startsWith(path));
    window.retry();
    await page.quiet();
    page.breaks(null);
    expect(window.reply()).toMatchObject({ error: expect.objectContaining({ status: 409 }) });
    expect(window.asked.length).toBeLessThanOrEqual(3);
    expect(page.errors).toEqual([]);
  });

  it.each(["list", "overview"] as const)("doesn't wait for good while an edit to a project is on its way (%s)", async (mode) => {
    const { page, versionOf } = await opened();
    const stale = { drafts: [{ ref: "rule:a", version: await versionOf() }] };
    const window = previewWindow(page, mode, (list) => (list ? stale : null));
    await page.quiet();
    // The window asks; before the server reads, someone saves again and this page starts to save a project, which is held back.
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    page.holds((path) => (path === "/api/drafts" ? gate : undefined));
    page.during(0, async () => {
      await page.roberta("/api/drafts", { items: [{ after: aRule("a", "y") }] });
      void page.sync.save([{ after: { kind: "project", value: project("blog", LOCALES) } }]);
    });
    window.retry();
    await page.quiet();
    expect(page.sync.pending()).toBe(true);
    release();
    await page.quiet();
    page.holds(() => undefined);
    expect(page.sync.pending()).toBe(false);
    expect(window.reply()).toMatchObject({ error: expect.objectContaining({ status: 409 }) });
    // Each screen drawn with the edit on top asks again, and the 409 that follows reloads once.
    expect(window.asked.length).toBeLessThanOrEqual(6);
    expect(page.errors).toEqual([]);
  });
});
