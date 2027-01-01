import { beforeEach, describe, expect, it } from "vitest";

import {
  ALL_LOCALES,
  type ApprovalRequest,
  type Change,
  type ContentSource,
  type DeletionImpact,
  type Project,
  type Scope,
  changeScopes,
  deletionImpact,
  entityScope,
  inRemoved,
  previewDigest,
  INFLECTION_SCOPE,
  scopeKey,
  touchesRemoved,
} from "../src/index.js";
import { sqlite } from "../src/node/index.js";
import {
  type MachineIdentity,
  type SignedInUser,
  type SqlDatabase,
  createConstellation,
  memorySnapshots,
  passkeys,
} from "../src/server/index.js";
import { summarizeChanges } from "../src/requests.js";
import { MAX_DRAFT_BYTES, draftBytes, loadRequests, saveDraft, saveRequest } from "../src/server/store.js";
import {
  GLOBAL,
  SHARED_DE,
  asSeenNow,
  at,
  change,
  inflection,
  marker,
  project,
  rule,
  previewing,
  readingEverything,
  term,
  type EverythingAnswer,
} from "./fixtures.js";

const ADMIN = { email: "inger@example.com", name: "Inger" };
const EDITOR = { email: "roberta@example.com", name: "Roberta" };
const NO_GRANTS = { email: "bob@example.com", name: "Bob" };

let user: SignedInUser | MachineIdentity | null;
let db: SqlDatabase;
let realDb: SqlDatabase;
let app: ReturnType<typeof createConstellation>;
/** Every query, how many read a full request, and the size of the largest result. */
let reads: { queries: number; full: number; largest: number };
/** The projects whose entries each query read, without the shared lists. */
let projectsRead: Set<string>[];
/** Runs once, just before the next batch is written: what someone else does between a route's reads and its write. */
let beforeBatch: (() => Promise<unknown>) | undefined;

beforeEach(() => {
  user = ADMIN;
  beforeBatch = undefined;
  reads = { queries: 0, full: 0, largest: 0 };
  projectsRead = [];
  const real = sqlite();
  realDb = real;
  db = {
    async all(sql, params) {
      reads.queries++;
      if (sql.includes("* FROM requests")) reads.full++;
      const rows = await real.all(sql, params);
      projectsRead.push(
        new Set(
          sql.includes("json_each")
            ? [...JSON.stringify(rows).matchAll(/project\\*":\\*"([a-z]+)/g)].flatMap(([, id]) => (id && id !== "shared" ? [id] : []))
            : [],
        ),
      );
      reads.largest = Math.max(reads.largest, JSON.stringify(rows).length);
      return rows;
    },
    async batch(statements) {
      const interfere = beforeBatch;
      beforeBatch = undefined;
      await interfere?.();
      return real.batch(statements);
    },
  };
  app = readingEverything(previewing(createConstellation))({
    db,
    snapshots: memorySnapshots(),
    identity: async () => user,
    admins: [ADMIN.email],
  });
});

type Answer = { status: number; body: Record<string, unknown> & { error?: string } };

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> {
  body = await asSeenNow(body, stateOf);
  const response = await app.fetch(
    new Request(`https://constellation.test${path}`, {
      method,
      headers: body === undefined ? headers : { "content-type": "application/json", ...headers },
      body: body === undefined ? null : JSON.stringify(body),
    }),
  );
  const { requestId: _requestId, ...answer } = (await response.json()) as Answer["body"];
  return { status: response.status, body: answer };
}
const stateOf = async () => (await call("GET", "/api/everything")).body as unknown as EverythingAnswer;

const HELP: ContentSource = { id: "default", name: "Help center" };
const MOBILE: ContentSource = { id: "mobile", name: "Mobile app" };
const shop = (extra: Partial<Project> = {}): Project =>
  project("shop", ["de-DE", "ja-JP"], { name: "Shop", sources: [HELP, MOBILE], ...extra });

async function seed() {
  const items = [shop(), project("www", ["de-DE"])].map((value) => ({ after: { kind: "project", value } }));
  expect((await call("POST", "/api/drafts", { items })).status).toBe(200);
  expect((await call("POST", "/api/publish", { refs: ["project:shop", "project:www"] })).status).toBe(200);
}

const addRule = (id: string, scope: Scope, instruction = "x"): Change =>
  change(null, { kind: "rule", value: rule(id, id, scope, instruction) });
const pendingRequest = (id: string, minute: number, changes: Change[]): ApprovalRequest => ({
  id,
  by: EDITOR.email,
  at: new Date(Date.UTC(2026, 11, 1, 10, minute)).toISOString(),
  note: "",
  changes,
  status: "pending",
  settledBy: null,
  settledAt: null,
  comment: "",
  preview: "",
});
/** Leaves every stored request as a version without summaries wrote it. */
const forgetSummaries = () => db.batch([{ sql: "UPDATE requests SET summary = NULL" }]);

describe("a pending request's changes", () => {
  const request = pendingRequest("r-1", 0, [addRule("a", at("shop", "de-DE")), addRule("b", at("shop", "de-DE")), addRule("c", GLOBAL)]);
  const path = "/api/requests/r-1";

  beforeEach(async () => {
    await seed();
    await db.batch([saveRequest(request)]);
  });

  it("stay out of the state, which counts them and lists their layers once", async () => {
    const { changes: _changes, ...rest } = request;
    expect((await stateOf()).requests).toEqual([{ ...rest, changeCount: 3, scopes: [at("shop", "de-DE"), GLOBAL] }]);
  });

  it("are named with one project's entries in memory at a time, however many projects they are in", async () => {
    const projects = ["shop", "www", "docs", "blog"];
    const entry = (id: string, scope: Scope): Change => change(null, { kind: "term", value: term(id, scope, "Cart", "Wagen") });
    const items = [
      ...["docs", "blog"].map((id) => ({ after: { kind: "project", value: project(id, ["de-DE"]) } })),
      ...projects.flatMap((id) => [addRule(`${id}-rule`, at(id, "global")), entry(`${id}-term`, at(id, "de-DE"))]),
      addRule("everywhere", GLOBAL),
    ];
    expect((await call("POST", "/api/drafts", { items: items.map(({ after }) => ({ after })) })).status).toBe(200);
    const changes = projects.flatMap((id) => [
      entry(`${id}-new`, at(id, "de-DE", "default")),
      entry(`${id}-other`, at(id, "ja-JP")),
      change(null, { kind: "rule", value: rule(`${id}-new-rule`, `${id}-rule`, at(id, "de-DE"), "x") }),
      change(null, { kind: "rule", value: rule(`${id}-global`, "everywhere", at(id, "global"), "x") }),
      change(null, { kind: "marker", value: marker(`${id}-off`, at(id, "de-DE"), "rules", `${id}-rule`, "off") }),
      change(null, { kind: "marker", value: marker(`${id}-off-2`, at(id, "de-DE"), "rules", "everywhere", "off") }),
    ]);
    await db.batch([saveRequest(pendingRequest("r-2", 1, changes))]);
    projectsRead = [];
    const { body } = await call("GET", "/api/requests/r-2");
    expect((body.changes as { kind: string; title: string }[]).map((w) => `${w.kind}, ${w.title}`)).toEqual(
      projects.flatMap((id) => [
        "New override, Cart",
        "New term, Cart",
        `New override, ${id}-rule`,
        "New override, everywhere",
        `Turned off, Rule: ${id}-rule`,
        "Turned off, Rule: everywhere",
      ]),
    );
    expect(Math.max(...projectsRead.map((read) => read.size))).toBe(1);
    expect(new Set(projectsRead.flatMap((read) => [...read]))).toEqual(new Set(projects));
  });

  it("open for everyone signed in, with or without grants", async () => {
    const changes = request.changes.map((c) => ({
      ...c,
      kind: "New rule",
      title: c.after?.kind === "rule" ? c.after.value.category : "",
    }));
    for (const person of [ADMIN, EDITOR, NO_GRANTS]) {
      user = person;
      expect(await call("GET", path), person.name).toEqual({ status: 200, body: JSON.parse(JSON.stringify({ ...request, changes })) });
    }
  });

  it("stay closed to service accounts and to callers who aren't signed in", async () => {
    const grants = [{ project: "*", source: "*", locale: "*", permissions: ["glossary:read", "glossary:draft"] }];
    const { body } = await call("POST", "/api/service-accounts", { name: "CI", grants, key: { name: "Key" } });
    const key = { authorization: `Bearer ${(body.key as { secret: string }).secret}` };
    const machine: MachineIdentity = { machine: "e367826f93b8d71185e03fe518aff3b4.access" };
    const linked = await call("POST", `/api/service-accounts/${String(body.id)}/identities`, { name: "Deploy", subject: machine.machine });
    expect(linked.status).toBe(200);
    const refused = { status: 401, body: { error: "Sign in to use Constellation", code: "SIGN_IN_REQUIRED" } };
    for (const [who, as, headers] of [
      ["signed out", null, {}],
      ["key", null, key],
      ["machine identity", machine, {}],
    ] as const) {
      user = as;
      // The same for a request that doesn't exist, so the answer reveals nothing.
      for (const each of [path, "/api/requests/unknown"]) expect(await call("GET", each, undefined, headers), who).toEqual(refused);
    }

    app = readingEverything(previewing(createConstellation))({
      db,
      snapshots: memorySnapshots(),
      identity: passkeys({ origin: "https://constellation.test" }),
      admins: [ADMIN.email],
    });
    expect((await call("GET", path)).status).toBe(401);
  });

  it("answer 404 for an unknown request, and still open once settled, whatever settled it", async () => {
    expect(await call("GET", "/api/requests/unknown")).toEqual({
      status: 404,
      body: { error: "No such request", code: "REQUEST_NOT_FOUND" },
    });
    const { body: pending } = await call("GET", path);
    for (const status of ["approved", "changes", "withdrawn", "closed"] as const) {
      await db.batch([saveRequest({ ...request, id: status, status })]);
      expect(await call("GET", `/api/requests/${status}`), status).toEqual({ status: 200, body: { ...pending, id: status, status } });
      for (const action of ["approve", "return", "withdraw"])
        expect(await call("POST", `/api/requests/${status}/${action}`, {}), `${status}, ${action}`).toEqual({
          status: 409,
          body: { error: "This request is already closed", code: "REQUEST_CLOSED" },
        });
    }
    // Opening is a GET only.
    expect((await call("POST", path, {})).status).toBe(405);
  });

  it("never load with the state, also for requests stored before summaries", async () => {
    const long = "x".repeat(45_000);
    const large = Array.from({ length: 5 }, (_, r) =>
      pendingRequest(
        `large-${r}`,
        r + 1,
        Array.from({ length: 40 }, (_, i) => addRule(`${r}-${i}`, at("shop", "de-DE"), long)),
      ),
    );
    await db.batch(large.map(saveRequest));
    reads = { queries: 0, full: 0, largest: 0 };
    const listed = await stateOf();
    expect(JSON.stringify(listed.requests).length).toBeLessThan(3_000);
    expect(reads.full).toBe(0);
    expect(reads.largest).toBeLessThan(5_000);

    await forgetSummaries();
    const { queries } = reads;
    expect(await stateOf()).toEqual(listed);
    expect(reads.queries).toBe(2 * queries);
    expect(reads.full).toBe(0);
    expect(reads.largest).toBeLessThan(5_000);
  });

  it("are limited together with their summary, which the database stores in the same row", async () => {
    const asked = (source: (i: number) => string) =>
      Array.from({ length: 1_500 }, (_, i) => addRule(`big-${i}`, at("shop", "de-DE", source(i)), "x".repeat(880)));
    const layers = asked((i) => `source-${1_000 + i}`);
    const size = new TextEncoder().encode(JSON.stringify(layers)).length;
    expect(size).toBeLessThan(1_900_000);
    for (const [changes, status] of [
      [layers, 413],
      [asked(() => "source-1000"), 200],
    ] as const) {
      expect(JSON.stringify(changes)).toHaveLength(size);
      await db.batch([{ sql: "DELETE FROM drafts" }, ...changes.map(saveDraft)]);
      const refs = changes.map((c) => c.ref);
      expect((await call("POST", "/api/requests", { refs })).status).toBe(status);
    }
  });

  it("don't open through the routes that settle them", async () => {
    for (const action of ["approve", "return", "withdraw"]) expect((await call("GET", `${path}/${action}`)).status, action).toBe(405);
    expect((await stateOf()).requests).toMatchObject([{ id: "r-1", status: "pending" }]);
  });

  it("aren't read for a request settled before summaries were stored", async () => {
    await forgetSummaries();
    await db.batch([{ sql: "UPDATE requests SET status = 'approved'" }]);
    reads.full = 0;
    expect((await stateOf()).requests).toMatchObject([{ id: "r-1", status: "approved", changeCount: 0, scopes: [] }]);
    expect(reads.full).toBe(0);
  });
});

describe("what a removal does to pending requests", () => {
  const LAYERS = [
    GLOBAL,
    SHARED_DE,
    at("shop", "global"),
    at("shop", "de-DE"),
    at("shop", "ja-JP"),
    at("shop", "global", "mobile"),
    at("shop", "de-DE", "mobile"),
    at("shop", "ja-JP", "mobile"),
    at("shop", "de-DE", "default"),
    at("www", "de-DE"),
  ];
  // A request for every layer, and one for every two layers.
  const layerSets: Scope[][] = LAYERS.flatMap((a, i) => [[a], ...LAYERS.slice(i + 1).map((b) => [a, b])]);
  // A change can hold an entry from another layer than its own, which counts too.
  const moved: Change = {
    ...addRule("moved", at("shop", "de-DE", "mobile")),
    before: { kind: "rule", value: rule("moved", "moved", at("shop", "de-DE"), "x") },
  };
  const renamed = change({ kind: "project", value: shop() }, { kind: "project", value: shop({ name: "Store" }) });
  const requests = [...layerSets.map((scopes, r) => scopes.map((s, i) => addRule(`${r}-${i}`, s))), [moved], [renamed]].map((changes, r) =>
    pendingRequest(`r-${r}`, r, changes),
  );

  /** `deletionImpact` worked out from every change of `pending`, without their summaries. */
  function impactFromChanges(state: EverythingAnswer, changes: Change[], pending: ApprovalRequest[]): DeletionImpact {
    const impact = deletionImpact({ ...state, requests: [] }, changes);
    if (!impact) throw new Error("nothing is removed");
    const touched = pending.filter((r) => r.changes.some((c) => touchesRemoved(impact.removed, c)));
    const inside = touched.filter((r) => r.changes.every((c) => changeScopes(c).every((s) => inRemoved(impact.removed, s))));
    const listed = (some: ApprovalRequest[]) => state.requests.filter((s) => some.some((r) => r.id === s.id));
    const requires = [...impact.entries.map(entityScope), ...inside.flatMap((r) => r.changes.flatMap(changeScopes))];
    return {
      ...impact,
      closes: listed(inside),
      blocks: listed(touched.filter((r) => !inside.includes(r))),
      requires: [...new Map(requires.map((s) => [scopeKey(s), s])).values()],
    };
  }

  describe.each(["stored with a summary", "stored before summaries"])("%s", (stored) => {
    it.each<[string, Project | null]>([
      ["the project", null],
      ["a source", shop({ sources: [HELP] })],
      ["a locale of the project", shop({ locales: ["ja-JP"] })],
      ["a locale of one source", shop({ sources: [HELP, { ...MOBILE, locales: ["ja-JP"] }] })],
    ])("is the same as with every change at hand, removing %s", async (_what, after) => {
      await seed();
      await db.batch(requests.map(saveRequest));
      user = EDITOR;
      const item = after ? { after: { kind: "project", value: after } } : { ref: "project:shop", after: null };
      expect((await call("POST", "/api/drafts", { items: [item] })).status).toBe(200);
      const asked = await call("POST", "/api/requests", { refs: ["project:shop"], note: "Remove" });
      const id = (asked.body as unknown as EverythingAnswer).requests.find((r) => r.note === "Remove")?.id;
      user = ADMIN;
      const { changes } = (await call("GET", `/api/requests/${id}`)).body as unknown as ApprovalRequest;
      if (stored === "stored before summaries") await forgetSummaries();
      const approve = async (state: EverythingAnswer, impact: DeletionImpact) =>
        call("POST", `/api/requests/${id}/approve`, { confirm: await previewDigest(state.workspace, changes, impact) });

      // Newest first, as the state lists them.
      const newestFirst = requests.toReversed();
      const before = await stateOf();
      const expected = impactFromChanges(before, changes, newestFirst);
      expect(expected.closes.length).toBeGreaterThan(0);
      expect(expected.blocks.length).toBeGreaterThan(0);
      expect(deletionImpact(before, changes, id)).toEqual(expected);

      const blocked = await approve(before, expected);
      expect(blocked.status).toBe(409);
      expect([...(blocked.body.error ?? "").matchAll(/\((r-\d+)\)/g)].map((m) => m[1])).toEqual(expected.blocks.map((r) => r.id));

      const blocking = new Set(expected.blocks.map((r) => r.id));
      await db.batch([...blocking].map((each) => ({ sql: "DELETE FROM requests WHERE id = ?", params: [each] })));
      // The digest names the blocking requests, so the earlier one no longer matches and the new one does.
      expect((await approve(before, expected)).status).toBe(409);
      const unblocked = await stateOf();
      const left = impactFromChanges(
        unblocked,
        changes,
        newestFirst.filter((r) => !blocking.has(r.id)),
      );
      expect((await approve(unblocked, left)).status).toBe(200);
      const closed = (await stateOf()).requests.filter((r) => r.status === "closed").map((r) => r.id);
      expect(closed).toEqual(expected.closes.map((r) => r.id));
    });
  });
});

describe("a request's summary", () => {
  const moved: Change = {
    ...addRule("moved", at("shop", "de-DE", "mobile")),
    before: { kind: "rule", value: rule("moved", "moved", at("shop", "de-DE"), "x") },
  };
  const renamed = change({ kind: "project", value: shop() }, { kind: "project", value: shop({ name: "Store" }) });
  const inflected = change(null, { kind: "inflection", value: inflection("de", { words: [["child", "children"]] }) });

  it("lists each layer once, in the order its changes first write it, whichever side of a change holds it", () => {
    expect(summarizeChanges([])).toEqual({ changeCount: 0, scopes: [] });
    expect(summarizeChanges([addRule("a", GLOBAL), moved, renamed, inflected, addRule("b", GLOBAL), moved])).toEqual({
      changeCount: 6,
      scopes: [GLOBAL, at("shop", "de-DE", "mobile"), at("shop", "de-DE"), at("shop", ALL_LOCALES)],
    });
  });

  it("is what the state shows for a project change and for inflection rules, and for a request without a summary", async () => {
    await seed();
    user = EDITOR;
    const items = [
      { after: { kind: "project", value: shop({ name: "Store" }) } },
      { after: { kind: "inflection", value: inflection("de", { words: [["child", "children"]] }) } },
    ];
    const saved = await call("POST", "/api/drafts", { items });
    expect(saved, saved.body.error).toMatchObject({ status: 200 });
    const asked = await call("POST", "/api/requests", { refs: ["project:shop", "inflection:de"] });
    expect(asked.status).toBe(200);
    const expected = [{ changeCount: 2, scopes: [at("shop", ALL_LOCALES), INFLECTION_SCOPE] }];
    expect((asked.body as unknown as EverythingAnswer).requests).toMatchObject(expected);
    await forgetSummaries();
    expect((await stateOf()).requests).toMatchObject(expected);
  });

  it("is the same worked out by the database, whichever side of a change holds a layer", async () => {
    await seed();
    await db.batch([
      saveRequest(pendingRequest("r-1", 0, [addRule("a", GLOBAL), moved, renamed, inflected])),
      saveRequest(pendingRequest("r-2", 1, [])),
    ]);
    const stored = await loadRequests(db);
    await forgetSummaries();
    expect(await loadRequests(db)).toEqual(stored);
  });

  it("is worked out for a request an older version wrote after the upgrade, which then settles like any other", async () => {
    await seed();
    const old = pendingRequest("old-1", 0, [addRule("a", at("shop", "de-DE")), addRule("b", GLOBAL)]);
    // What the version before summaries inserts: no `summary` column.
    await db.batch([
      {
        sql: "INSERT INTO requests (id, by, at, note, changes, status, comment, preview) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        params: [old.id, old.by, old.at, old.note, JSON.stringify(old.changes), old.status, old.comment, old.preview],
      },
    ]);
    expect((await db.all("SELECT summary FROM requests"))[0]?.summary).toBeNull();
    expect((await stateOf()).requests).toMatchObject([{ id: "old-1", changeCount: 2, scopes: [at("shop", "de-DE"), GLOBAL] }]);
    expect(((await call("GET", "/api/requests/old-1")).body as unknown as ApprovalRequest).changes).toMatchObject(old.changes);
    const confirm = await previewDigest((await stateOf()).workspace, old.changes, null);
    expect((await call("POST", "/api/requests/old-1/approve", { confirm })).status).toBe(200);
    // Settled, it is no longer worked out, so it has none to show.
    expect((await stateOf()).requests).toMatchObject([{ id: "old-1", status: "approved", changeCount: 0, scopes: [] }]);
    expect((await stateOf()).workspace.rules.map((r) => r.id).sort()).toEqual(["a", "b"]);
  });
});

describe("with all the drafts taking the limit", () => {
  const request = pendingRequest("r-1", 0, [addRule("asked", GLOBAL, "x".repeat(1_000))]);
  const drafts = Array.from({ length: 21 }, (_, i) => addRule(`big-${i}`, GLOBAL, "x".repeat(500_000)));
  const paths = ["/api/drafts", "/api/requests/r-1/withdraw", "/api/requests/r-1/return"];

  beforeEach(async () => {
    await seed();
    await db.batch([saveRequest(request), ...drafts.map(saveDraft)]);
    expect(await draftBytes(db)).toBeGreaterThan(MAX_DRAFT_BYTES);
  });

  it("refuses service accounts and callers who aren't signed in before anything about the room", async () => {
    const grants = [{ project: "*", source: "*", locale: "*", permissions: ["glossary:read", "glossary:draft"] }];
    const { body } = await call("POST", "/api/service-accounts", { name: "CI", grants, key: { name: "Key" } });
    const key = { authorization: `Bearer ${(body.key as { secret: string }).secret}` };
    const machine: MachineIdentity = { machine: "e367826f93b8d71185e03fe518aff3b4.access" };
    expect(
      (await call("POST", `/api/service-accounts/${String(body.id)}/identities`, { name: "Deploy", subject: machine.machine })).status,
    ).toBe(200);
    const bytes = await draftBytes(db);
    for (const [who, as, headers] of [
      ["signed out", null, {}],
      ["key", null, key],
      ["machine identity", machine, {}],
    ] as const) {
      user = as;
      for (const path of paths) {
        const items = [{ after: { kind: "rule", value: rule("new", "new", GLOBAL, "x") } }];
        expect(await call("POST", path, { items, comment: "No" }, headers), `${who} ${path}`).toEqual({
          status: 401,
          body: { error: "Sign in to use Constellation", code: "SIGN_IN_REQUIRED" },
        });
      }
    }
    expect(await draftBytes(db)).toBe(bytes);
    expect((await loadRequests(db)).map((r) => r.status)).toEqual(["pending"]);
  });

  it.each(["withdraw", "return"])("answers 409, not 413, when someone settled the request after it was read: %s", async (action) => {
    user = action === "withdraw" ? EDITOR : ADMIN;
    const bytes = await draftBytes(db);
    beforeBatch = () =>
      realDb.batch([{ sql: "UPDATE requests SET status = 'approved', settled_by = 'x', settled_at = 't' WHERE id = 'r-1'" }]);
    expect(await call("POST", `/api/requests/r-1/${action}`, { comment: "No" })).toEqual({
      status: 409,
      body: { error: "This request is already closed", code: "REQUEST_CLOSED" },
    });
    expect(await draftBytes(db)).toBe(bytes);
    expect((await loadRequests(db)).map((r) => r.status)).toEqual(["approved"]);
  });

  it("writes nothing for a save when a publish lands each time it tries, also once there is room", async () => {
    await db.batch([{ sql: "DELETE FROM drafts WHERE ref != 'rule:big-0'" }]);
    const bytes = await draftBytes(db);
    const publishAgain = async () => {
      await realDb.batch([{ sql: "INSERT INTO publishes (number) SELECT COALESCE(MAX(number), 0) + 1 FROM publishes" }]);
      beforeBatch = publishAgain;
    };
    beforeBatch = publishAgain;
    const items = [{ after: { kind: "rule", value: rule("new", "new", GLOBAL, "x".repeat(1_000)) } }];
    expect((await call("POST", "/api/drafts", { items })).status).toBe(409);
    expect(await draftBytes(db)).toBe(bytes);
  });
});
