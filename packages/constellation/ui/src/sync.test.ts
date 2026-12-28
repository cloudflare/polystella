import { describe, expect, it } from "vitest";
import type { ConstellationState } from "../../src/server/index.js";
import { GLOBAL, rule, workspace } from "../../tests/fixtures.js";
import { type DraftItem, UNSAVED, createSync } from "./sync";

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
const ok = (s: ConstellationState) => new Response(JSON.stringify(s));
const failure = (status: number, error: string) => new Response(JSON.stringify({ error }), { status });
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A fetch whose requests stay open until the test answers them, oldest first. */
function stubServer() {
  const calls: string[] = [];
  const open: ((answer: Response | Error) => void)[] = [];
  const fetch = (path: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${path}`);
    return new Promise<Response>((resolve, reject) => open.push((a) => (a instanceof Error ? reject(a) : resolve(a))));
  };
  const answer = async (a: Response | Error) => {
    await flush();
    const settle = open.shift();
    if (!settle) throw new Error("No request is open");
    settle(a);
    await flush();
  };
  return { calls, fetch, answer };
}

async function setup() {
  const server = stubServer();
  const shown: ConstellationState[] = [];
  const errors: string[] = [];
  const sync = createSync({ fetch: server.fetch, show: (s) => shown.push(s), fail: (m) => errors.push(m) });
  const loaded = sync.load();
  await server.answer(ok(state()));
  await loaded;
  const shownDrafts = () => shown.at(-1)?.drafts.map((d) => d.ref);
  const shownVersions = () => shown.at(-1)?.drafts.map((d) => d.version);
  return { server, sync, errors, shownDrafts, shownVersions };
}

describe("sync", () => {
  it("sends one request at a time, in order, and keeps later edits on screen while earlier answers land", async () => {
    const { server, sync, shownDrafts } = await setup();
    const first = sync.write("/api/drafts", {}, saveRule("a"));
    const second = sync.write("/api/drafts", {}, saveRule("b"));
    await flush();
    expect(server.calls).toEqual(["GET /api/state", "POST /api/drafts"]);
    expect(shownDrafts()).toEqual(["rule:a", "rule:b"]);
    await server.answer(ok(state("a")));
    expect(server.calls).toHaveLength(3);
    expect(shownDrafts()).toEqual(["rule:a", "rule:b"]);
    await server.answer(ok(state("a", "b")));
    expect(await first).toMatchObject({ drafts: [{ ref: "rule:a" }] });
    expect(await second).toMatchObject({ drafts: [{ ref: "rule:a" }, { ref: "rule:b" }] });
    expect(shownDrafts()).toEqual(["rule:a", "rule:b"]);
  });

  it("gives an edit no version until its save is answered, so nobody can publish it before", async () => {
    const { server, sync, shownVersions } = await setup();
    const saved = sync.write("/api/drafts", {}, saveRule("a"));
    expect(shownVersions()).toEqual([UNSAVED]);
    await server.answer(ok(state("a")));
    await saved;
    expect(shownVersions()).toEqual(["of a"]);
  });

  it("puts back the drafts from before a failed save, even when the reload after it fails too", async () => {
    const { server, sync, errors, shownDrafts } = await setup();
    const saved = sync.write("/api/drafts", {}, saveRule("a"));
    expect(shownDrafts()).toEqual(["rule:a"]);
    await server.answer(failure(400, "rule.category is too long"));
    expect(await saved).toBeNull();
    expect(shownDrafts()).toEqual([]);
    await server.answer(new TypeError("Failed to fetch"));
    expect(server.calls).toEqual(["GET /api/state", "POST /api/drafts", "GET /api/state"]);
    expect(shownDrafts()).toEqual([]);
    expect(errors).toEqual(["rule.category is too long"]);
  });

  it("holds a newer save until the reload after a failure answers, so the reload's older state can't replace it", async () => {
    const { server, sync, shownDrafts } = await setup();
    const failed = sync.write("/api/drafts", {}, saveRule("a"));
    await server.answer(failure(409, "Someone else published at the same time"));
    await failed;
    const next = sync.write("/api/drafts", {}, saveRule("b"));
    await flush();
    expect(server.calls.at(-1)).toBe("GET /api/state");
    await server.answer(ok(state()));
    expect(shownDrafts()).toEqual(["rule:b"]);
    await server.answer(ok(state("b")));
    await next;
    expect(server.calls).toEqual(["GET /api/state", "POST /api/drafts", "GET /api/state", "POST /api/drafts"]);
    expect(shownDrafts()).toEqual(["rule:b"]);
  });

  it("keeps a queued edit on screen when the edit before it fails", async () => {
    const { server, sync, errors, shownDrafts } = await setup();
    const first = sync.write("/api/drafts", {}, saveRule("a"));
    const second = sync.write("/api/drafts", {}, saveRule("b"));
    expect(shownDrafts()).toEqual(["rule:a", "rule:b"]);
    await server.answer(failure(400, "rule.category is too long"));
    expect(await first).toBeNull();
    expect(shownDrafts()).toEqual(["rule:b"]);
    await server.answer(ok(state("b")));
    expect(await second).toMatchObject({ drafts: [{ ref: "rule:b" }] });
    await server.answer(ok(state("b")));
    expect(server.calls).toEqual(["GET /api/state", "POST /api/drafts", "POST /api/drafts", "GET /api/state"]);
    expect(shownDrafts()).toEqual(["rule:b"]);
    expect(errors).toEqual(["rule.category is too long"]);
    expect(sync.pending()).toBe(false);
  });

  it("shares one reload between calls made while it waits in line", async () => {
    const { server, sync } = await setup();
    const save = sync.write("/api/drafts", {}, saveRule("a"));
    const reloads = [sync.load(), sync.load()];
    await server.answer(ok(state("a")));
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
    const sync = createSync({ fetch, show: (s) => shown.push(s), fail: (m) => errors.push(m) });
    const shownDrafts = () => shown.at(-1)?.drafts.map((d) => d.ref);
    const loaded = sync.load();
    await server.answer(ok(state()));
    await loaded;

    const refetch = sync.aside<{ failed: string[] }>("/slow", {});
    const first = sync.write("/api/drafts", {}, saveRule("a"));
    await server.answer(ok(state("a")));
    expect(await first).toMatchObject({ drafts: [{ ref: "rule:a" }] });
    const second = sync.write("/api/drafts", {}, saveRule("b"));
    await flush();
    endSlow(new Response(JSON.stringify({ failed: ["workers-ai"] })));
    expect(await refetch).toEqual({ failed: ["workers-ai"] });
    await flush();
    // The reload waits for the second edit, which is still on its way.
    expect(server.calls).toEqual(["GET /api/state", "POST /api/drafts", "POST /api/drafts"]);
    expect(shownDrafts()).toEqual(["rule:a", "rule:b"]);
    await server.answer(ok(state("a", "b")));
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
    const save = sync.write("/api/drafts", {}, saveRule("a"));
    await flush();
    const opened = sync.read("/api/requests/r1");
    await flush();
    expect(server.calls).toEqual(["GET /api/state", "POST /api/drafts", "GET /api/requests/r1"]);
    await server.answer(ok(state("a")));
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
    const approved = sync.write("/api/requests/r1/approve", {}, [], (message) => own.push(message));
    await server.answer(failure(409, "This request is already closed"));
    expect(await approved).toBeNull();
    await flush();
    expect(server.calls.at(-1)).toBe("GET /api/state");
    expect(own).toEqual(["This request is already closed"]);
    expect(errors).toEqual([]);
  });

  it("takes back the drafts of a refused save even when its error goes to its own handler", async () => {
    const { server, sync, errors, shownDrafts } = await setup();
    const own: string[] = [];
    const saved = sync.write("/api/drafts", {}, saveRule("a"), (message) => own.push(message));
    expect(shownDrafts()).toEqual(["rule:a"]);
    await server.answer(failure(413, "There is no room for this in the drafts."));
    expect(await saved).toBeNull();
    expect(shownDrafts()).toEqual([]);
    expect(own).toEqual(["There is no room for this in the drafts."]);
    expect(errors).toEqual([]);
  });

  it("doesn't count a request beside the line as unsaved work, and lets an edit go at once", async () => {
    const { server, sync } = await setup();
    const refetch = sync.aside("/api/model-prices/refresh", {});
    await flush();
    expect(sync.pending()).toBe(false);
    void sync.write("/api/drafts", {}, saveRule("a"));
    await flush();
    expect(server.calls).toEqual(["GET /api/state", "POST /api/model-prices/refresh", "POST /api/drafts"]);
    expect(sync.pending()).toBe(true);
    await server.answer(new Response("{}"));
    await refetch;
    await server.answer(ok(state("a")));
  });

  it("reports the HTTP status when loading the state fails, and none for a network error", async () => {
    const server = stubServer();
    const failures: [string, number | undefined][] = [];
    const sync = createSync({ fetch: server.fetch, show: () => {}, fail: (m, status) => failures.push([m, status]) });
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
    const sync = createSync({ fetch: server.fetch, show: () => {}, fail: (m, status) => failures.push([m, status]) });
    const saved = sync.write("/api/drafts", {});
    await server.answer(failure(401, "Sign in first"));
    expect(await saved).toBeNull();
    expect(failures).toEqual([["Sign in first", undefined]]);
  });
});
