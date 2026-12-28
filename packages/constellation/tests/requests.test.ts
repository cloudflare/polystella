import { beforeEach, describe, expect, it } from "vitest";

import {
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
  scopeKey,
  touchesRemoved,
} from "../src/index.js";
import { sqlite } from "../src/node/index.js";
import {
  type ConstellationState,
  type MachineIdentity,
  type SignedInUser,
  type SqlDatabase,
  createConstellation,
  memorySnapshots,
  passkeys,
} from "../src/server/index.js";
import { saveRequest } from "../src/server/store.js";
import { GLOBAL, SHARED_DE, at, change, project, rule } from "./fixtures.js";

const ADMIN = { email: "inger@example.com", name: "Inger" };
const EDITOR = { email: "roberta@example.com", name: "Roberta" };
const NO_GRANTS = { email: "bob@example.com", name: "Bob" };

let user: SignedInUser | MachineIdentity | null;
let db: SqlDatabase;
let app: ReturnType<typeof createConstellation>;
/** Reads of a full request: how many, how many at the same moment at most, and the size of the largest result of any query. */
let reads: { full: number; together: number; largest: number };

beforeEach(() => {
  user = ADMIN;
  reads = { full: 0, together: 0, largest: 0 };
  let open = 0;
  const real = sqlite();
  db = {
    async all(sql, params) {
      const full = sql.includes("* FROM requests");
      if (full) {
        reads.full++;
        reads.together = Math.max(reads.together, ++open);
        // Takes a moment, as a real database does, so reads started together overlap.
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      const rows = await real.all(sql, params);
      reads.largest = Math.max(reads.largest, JSON.stringify(rows).length);
      if (full) open--;
      return rows;
    },
    batch: (statements) => real.batch(statements),
  };
  app = createConstellation({ db, snapshots: memorySnapshots(), identity: async () => user, admins: [ADMIN.email] });
});

type Answer = { status: number; body: Record<string, unknown> & { error?: string } };

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> {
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
const stateOf = async () => (await call("GET", "/api/state")).body as unknown as ConstellationState;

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

  it("open for everyone signed in, with or without grants", async () => {
    for (const person of [ADMIN, EDITOR, NO_GRANTS]) {
      user = person;
      expect(await call("GET", path), person.name).toEqual({ status: 200, body: JSON.parse(JSON.stringify(request)) });
    }
  });

  it("stay closed to service accounts and to callers who aren't signed in", async () => {
    const grants = [{ project: "*", source: "*", locale: "*", permissions: ["glossary:read", "glossary:draft"] }];
    const { body } = await call("POST", "/api/service-accounts", { name: "CI", grants, key: { name: "Key" } });
    const key = { authorization: `Bearer ${(body.key as { secret: string }).secret}` };
    const machine: MachineIdentity = { machine: "e367826f93b8d71185e03fe518aff3b4.access" };
    const linked = await call("POST", `/api/service-accounts/${String(body.id)}/identities`, { name: "Deploy", subject: machine.machine });
    expect(linked.status).toBe(200);
    const refused = { status: 401, body: { error: "Sign in to use Constellation" } };
    for (const [who, as, headers] of [
      ["signed out", null, {}],
      ["key", null, key],
      ["machine identity", machine, {}],
    ] as const) {
      user = as;
      // The same for a request that doesn't exist, so the answer reveals nothing.
      for (const each of [path, "/api/requests/unknown"]) expect(await call("GET", each, undefined, headers), who).toEqual(refused);
    }

    app = createConstellation({
      db,
      snapshots: memorySnapshots(),
      identity: passkeys({ origin: "https://constellation.test" }),
      admins: [ADMIN.email],
    });
    expect((await call("GET", path)).status).toBe(401);
  });

  it("answer 404 for an unknown request and 409 for a settled one, whatever settled it", async () => {
    expect(await call("GET", "/api/requests/unknown")).toEqual({ status: 404, body: { error: "No such request" } });
    for (const status of ["approved", "changes", "withdrawn", "closed"] as const) {
      await db.batch([saveRequest({ ...request, id: status, status })]);
      expect(await call("GET", `/api/requests/${status}`), status).toEqual({
        status: 409,
        body: { error: "This request is already closed" },
      });
    }
    // Opening is a GET only.
    expect((await call("POST", path, {})).status).toBe(404);
  });

  it("never load together, also for requests stored before summaries", async () => {
    const long = "x".repeat(45_000);
    const large = Array.from({ length: 5 }, (_, r) =>
      pendingRequest(
        `large-${r}`,
        r + 1,
        Array.from({ length: 40 }, (_, i) => addRule(`${r}-${i}`, at("shop", "de-DE"), long)),
      ),
    );
    await db.batch(large.map(saveRequest));
    reads = { full: 0, together: 0, largest: 0 };
    const listed = await stateOf();
    expect(JSON.stringify(listed.requests).length).toBeLessThan(3_000);
    expect(reads.full).toBe(0);
    expect(reads.largest).toBeLessThan(5_000);

    await forgetSummaries();
    expect(await stateOf()).toEqual(listed);
    // One query per older request, one after another.
    expect(reads.full).toBe(6);
    expect(reads.together).toBe(1);
    expect(reads.largest).toBeLessThan(2_500_000);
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
  function impactFromChanges(state: ConstellationState, changes: Change[], pending: ApprovalRequest[]): DeletionImpact {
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
      const id = (asked.body as unknown as ConstellationState).requests.find((r) => r.note === "Remove")?.id;
      user = ADMIN;
      const { changes } = (await call("GET", `/api/requests/${id}`)).body as unknown as ApprovalRequest;
      if (stored === "stored before summaries") await forgetSummaries();
      const approve = async (state: ConstellationState, impact: DeletionImpact) =>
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
