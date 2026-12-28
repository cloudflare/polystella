import { beforeEach, describe, expect, it } from "vitest";

import {
  type ApprovalRequest,
  type Change,
  type ContentSource,
  type Entity,
  type Project,
  type Scope,
  deletionImpact,
  inRemoved,
  previewDigest,
} from "../src/index.js";
import { sqlite } from "../src/node/index.js";
import { type ConstellationState, type SignedInUser, type SqlDatabase, createConstellation, memorySnapshots } from "../src/server/index.js";
import { saveDraft, saveRequest, withinRemoved } from "../src/server/store.js";
import { GLOBAL, SHARED_DE, asSeenNow, at, inflection, project, rule, term } from "./fixtures.js";

const ADMIN = { email: "inger@example.com", name: "Inger" };
const EDITOR = { email: "roberta@example.com", name: "Roberta" };
const ADA = { email: "ada@example.com", name: "Ada" };

const DEFAULT: ContentSource = { id: "default", name: "Help center" };
const MOBILE: ContentSource = { id: "mobile", name: "Mobile app" };
const DOCS: ContentSource = { id: "docs", name: "Docs" };
const shop = (extra: Partial<Project> = {}): Project =>
  project("shop", ["de-DE", "ja-JP"], { name: "Shop", sources: [DEFAULT, MOBILE], ...extra });
const SHOP_DE = at("shop", "de-DE");
const SHOP_JA = at("shop", "ja-JP");
const MOBILE_DE = at("shop", "de-DE", "mobile");
const MOBILE_JA = at("shop", "ja-JP", "mobile");
const DEFAULT_DE = at("shop", "de-DE", "default");

let user: SignedInUser | null;
let db: SqlDatabase;
let app: ReturnType<typeof createConstellation>;

const appOn = (database: SqlDatabase) =>
  createConstellation({ db: database, snapshots: memorySnapshots(), identity: async () => user, admins: [ADMIN.email] });

beforeEach(() => {
  user = ADMIN;
  db = sqlite();
  app = appOn(db);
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
  // A new id on every error (tests/scenarios/request-log.ts), so answers can be compared whole.
  const { requestId: _requestId, ...answer } = (await response.json()) as Answer["body"];
  return { status: response.status, body: answer };
}

const stateOf = async () => (await call("GET", "/api/state")).body as unknown as ConstellationState;
const draft = (...entities: Entity[]) => call("POST", "/api/drafts", { items: entities.map((after) => ({ after })) });
const termAt = (id: string, scope: Scope): Entity => ({ kind: "term", value: term(id, scope, id, `${id}!`) });
const setGrants = (person: { email: string; name: string }, grants: Scope[]) =>
  call("POST", "/api/people", { ...person, grants: grants.map((g) => ({ ...g, source: g.source === "all" ? "*" : g.source })) });

/** What the publish dialog shows for `refs`, and the digest it sends to confirm it. */
async function preview(refs: string[]) {
  const state = await stateOf();
  const changes = state.drafts.filter((d) => refs.includes(d.ref));
  const impact = deletionImpact(state, changes);
  return { impact, confirm: await previewDigest(state.workspace, changes, impact) };
}

async function publish(refs: string[], confirm?: string) {
  return call("POST", "/api/publish", { refs, confirm: confirm ?? (await preview(refs)).confirm });
}

async function request(refs: string[], note = "") {
  const answer = await call("POST", "/api/requests", { refs, note });
  const asked = (answer.body as unknown as ConstellationState).requests.find((r) => r.note === note && r.status === "pending");
  return asked && ((await call("GET", `/api/requests/${asked.id}`)).body as unknown as ApprovalRequest);
}

/** What the approve button sends: the digest of what the approver sees now. */
async function approve(r: ApprovalRequest | undefined) {
  const state = await stateOf();
  const changes = r?.changes ?? [];
  const confirm = await previewDigest(state.workspace, changes, deletionImpact(state, changes, r?.id));
  return call("POST", `/api/requests/${r?.id}/approve`, { confirm });
}

async function approveDigest(r: ApprovalRequest | undefined) {
  const state = await stateOf();
  const changes = r?.changes ?? [];
  return { digest: await previewDigest(state.workspace, changes, deletionImpact(state, changes, r?.id)) };
}

const ids = (state: ConstellationState) => [...state.workspace.rules, ...state.workspace.terms].map((e) => e.id).sort();

async function seed(extra: Partial<Project> = {}, entities: Entity[] = []) {
  await draft(
    { kind: "project", value: shop(extra) },
    { kind: "project", value: project("www", ["de-DE"]) },
    termAt("shared-de", SHARED_DE),
    { kind: "rule", value: rule("shared", "voice", GLOBAL, "Be kind.") },
    termAt("shop-de", SHOP_DE),
    termAt("shop-ja", SHOP_JA),
    termAt("mobile-de", MOBILE_DE),
    termAt("mobile-ja", MOBILE_JA),
    termAt("default-de", DEFAULT_DE),
    termAt("www-de", at("www", "de-DE")),
    ...entities,
  );
  return publish((await stateOf()).drafts.map((d) => d.ref));
}

describe("removing a locale", () => {
  it("removes it from one source, or from the whole project, and a re-added locale starts empty", async () => {
    expect((await seed()).status).toBe(200);
    await draft({ kind: "project", value: shop({ sources: [DEFAULT, { ...MOBILE, locales: ["ja-JP"] }] }) });
    const { impact } = await preview(["project:shop"]);
    expect(impact?.removed).toEqual([{ project: "shop", source: "mobile", locale: "de-DE" }]);
    expect((await publish(["project:shop"])).status).toBe(200);
    expect((await stateOf()).releases.filter((r) => r.source === "mobile").map((r) => [r.number, r.locales, r.dropped])).toEqual([
      [1, ["de-DE", "ja-JP"], []],
      [2, [], ["de-DE"]],
    ]);
    // Project-level de-DE entries stay; only Mobile app's own go.
    expect(ids(await stateOf())).toEqual(["default-de", "mobile-ja", "shared", "shared-de", "shop-de", "shop-ja", "www-de"]);
    expect((await draft(termAt("again", MOBILE_DE))).body.error).toMatch(/Shop · Mobile app doesn't use de-DE/);
    expect((await draft(termAt("again", SHOP_DE))).status).toBe(200);
    await call("POST", "/api/drafts/discard", { refs: ["term:again"] });

    await draft({ kind: "project", value: shop({ locales: ["ja-JP"], sources: [DEFAULT, { ...MOBILE, locales: ["ja-JP"] }] }) });
    expect((await publish(["project:shop"])).status).toBe(200);
    // Shared entries and other projects keep the locale.
    expect(ids(await stateOf())).toEqual(["mobile-ja", "shared", "shared-de", "shop-ja", "www-de"]);
    expect((await draft(termAt("again", SHOP_DE))).body.error).toMatch(/Shop doesn't use de-DE/);

    await draft({ kind: "project", value: shop({ sources: [DEFAULT, { ...MOBILE, locales: ["ja-JP"] }] }) });
    expect((await preview(["project:shop"])).impact).toBeNull();
    expect((await publish(["project:shop"])).status).toBe(200);
    const state = await stateOf();
    expect([...state.workspace.terms].filter((t) => t.scope.project === "shop" && t.scope.locale === "de-DE")).toEqual([]);
    expect((await draft(termAt("again", SHOP_DE))).status).toBe(200);
  });

  it("needs a confirmation of what it removes, and not for other publishes", async () => {
    await seed();
    await draft({ kind: "project", value: shop({ locales: ["ja-JP"] }) });
    const unconfirmed = await call("POST", "/api/publish", { refs: ["project:shop"] });
    expect(unconfirmed).toEqual({
      status: 409,
      body: {
        error: "This removes things, so it needs a confirmation of its preview first. Review what this removes and confirm it.",
      },
    });
    expect(ids(await stateOf())).toContain("shop-de");
    await draft(termAt("plain", SHOP_JA));
    expect((await call("POST", "/api/publish", { refs: ["term:plain"] })).status).toBe(200);
  });

  it("is blocked by a request spanning a removed and a kept language, and closes one entirely inside", async () => {
    await seed();
    await setGrants(EDITOR, [at("www", "de-DE")]);
    user = EDITOR;
    await draft(termAt("new-de", SHOP_DE), termAt("new-ja", SHOP_JA));
    const spanning = await request(["term:new-de", "term:new-ja"], "Spring copy");
    await draft(termAt("only-de", MOBILE_DE));
    const inside = await request(["term:only-de"], "Mobile copy");

    user = ADMIN;
    await draft({ kind: "project", value: shop({ locales: ["ja-JP"] }) });
    const { impact } = await preview(["project:shop"]);
    expect(impact?.blocks.map((r) => r.id)).toEqual([spanning?.id]);
    expect(impact?.closes.map((r) => r.id)).toEqual([inside?.id]);
    const before = await stateOf();
    const blocked = await publish(["project:shop"]);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toMatch(
      new RegExp(`Roberta's request “Spring copy” from \\d{4}-\\d{2}-\\d{2} \\(${spanning?.id}\\), which also changes things outside`),
    );
    const unchanged = await stateOf();
    expect(unchanged.workspace).toEqual(before.workspace);
    expect(unchanged.requests).toEqual(before.requests);

    // Withdrawn, its drafts come back; the de-DE one goes with the locale, the ja-JP one stays.
    user = EDITOR;
    expect((await call("POST", `/api/requests/${spanning?.id}/withdraw`, {})).status).toBe(200);
    user = ADMIN;
    expect((await preview(["project:shop"])).impact?.drafts.map((d) => d.ref)).toEqual(["term:new-de"]);
    expect((await publish(["project:shop"])).status).toBe(200);
    const state = await stateOf();
    expect(state.drafts.map((d) => d.ref)).toEqual(["term:new-ja"]);
    const closed = state.requests.find((r) => r.id === inside?.id);
    expect(closed).toMatchObject({ status: "closed", settledBy: ADMIN.email, comment: expect.stringMatching(/inside de-DE from Shop/) });
    expect(state.events.find((e) => e.requestId === inside?.id && e.type === "request" && /closed/.test(e.title))).toMatchObject({
      title: "Inger closed Roberta's request",
      detail: closed?.comment,
    });
    // A closed request can't be settled again, and never returns to the draft.
    user = EDITOR;
    expect((await call("POST", `/api/requests/${inside?.id}/withdraw`, {})).status).toBe(409);
    expect((await stateOf()).drafts.map((d) => d.ref)).toEqual(["term:new-ja"]);
  });

  it("refuses someone whose grants don't cover what it deletes or closes", async () => {
    await seed();
    await setGrants(EDITOR, [at("shop", "global"), SHOP_JA, at("shop", "ja-JP", "*")]);
    user = EDITOR;
    await draft({ kind: "project", value: shop({ locales: ["ja-JP"] }) });
    const refused = await publish(["project:shop"]);
    expect(refused.status).toBe(403);
    expect(refused.body.error).toMatch(/shop:all:de-DE/);

    // With every entry gone, a request inside the locale still needs grants to close.
    user = ADMIN;
    await call("POST", "/api/drafts/discard", { refs: ["project:shop"] });
    for (const ref of ["term:shop-de", "term:mobile-de", "term:default-de"])
      await call("POST", "/api/drafts", { items: [{ ref, after: null }] });
    expect((await publish(["term:shop-de", "term:mobile-de", "term:default-de"])).status).toBe(200);
    user = ADA;
    await draft(termAt("ada-de", DEFAULT_DE));
    await request(["term:ada-de"], "Ada's");
    user = EDITOR;
    await draft({ kind: "project", value: shop({ locales: ["ja-JP"] }) });
    expect((await preview(["project:shop"])).impact?.entries).toEqual([]);
    const closing = await publish(["project:shop"]);
    expect(closing.status).toBe(403);
    expect(closing.body.error).toMatch(/shop:default:de-DE/);
    expect((await stateOf()).requests).toMatchObject([{ status: "pending" }]);
  });
});

describe("a service account's request", () => {
  async function account() {
    const { body } = await call("POST", "/api/service-accounts", {
      name: "Translator bot",
      grants: [{ project: "shop", source: "*", locale: "*", permissions: ["glossary:draft"] }],
      key: { name: "First key" },
    });
    const key = String((body.key as { secret: string }).secret);
    const asBot = (method: string, path: string, payload?: unknown) => call(method, path, payload, { authorization: `Bearer ${key}` });
    const submit = async (note: string, ...entities: Entity[]) => {
      const sent = await asBot("POST", "/api/v1/requests", { items: entities.map((after) => ({ after })), note });
      expect(sent.status).toBe(200);
      return String(sent.body.id);
    };
    return { asBot, submit };
  }

  it("is closed when it lies entirely inside a removed locale, without anything returning to the shared draft", async () => {
    await seed();
    const { asBot, submit } = await account();
    const id = await submit("Bot copy", termAt("bot-de", SHOP_DE), termAt("bot-mobile", MOBILE_DE));
    await draft({ kind: "project", value: shop({ locales: ["ja-JP"] }) });
    const { impact } = await preview(["project:shop"]);
    expect(impact?.closes.map((r) => r.id)).toEqual([id]);
    expect((await publish(["project:shop"])).status).toBe(200);

    const state = await stateOf();
    expect(state.drafts).toEqual([]);
    expect(state.requests).toMatchObject([{ id, status: "closed", settledBy: ADMIN.email }]);
    expect(state.events.filter((e) => e.requestId === id && /closed/.test(e.title))).toHaveLength(1);
    // Only the asking and the closing are on record, and nothing can settle it again.
    expect(state.events.filter((e) => e.requestId === id)).toHaveLength(2);
    const again = await asBot("POST", `/api/v1/requests/${id}/withdraw`, {});
    expect(again.status).toBe(409);
    expect((await stateOf()).events.filter((e) => e.requestId === id)).toHaveLength(2);
    expect((await call("POST", `/api/requests/${id}/return`, { comment: "x" })).status).toBe(409);
    await expect(db.batch([{ sql: "UPDATE requests SET status = 'withdrawn' WHERE id = ?", params: [id] }])).rejects.toThrow();
    expect((await stateOf()).requests[0]?.status).toBe("closed");
  });

  it("blocks the publish when it spans a removed and a kept locale, until it's withdrawn", async () => {
    await seed();
    const { asBot, submit } = await account();
    const id = await submit("Bot spans", termAt("bot-de", SHOP_DE), termAt("bot-ja", SHOP_JA));
    await draft({ kind: "project", value: shop({ locales: ["ja-JP"] }) });
    const { impact } = await preview(["project:shop"]);
    expect(impact?.blocks.map((r) => r.id)).toEqual([id]);
    const blocked = await publish(["project:shop"]);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toMatch(
      new RegExp(`Translator bot \\(service account\\)'s request “Bot spans” from \\d{4}-\\d{2}-\\d{2} \\(${id}\\)`),
    );
    expect((await stateOf()).workspace.projects.shop?.locales).toEqual(["de-DE", "ja-JP"]);

    expect((await asBot("POST", `/api/v1/requests/${id}/withdraw`, {})).status).toBe(200);
    // Withdrawing a service account's request never puts it in the shared draft.
    expect((await stateOf()).drafts.map((d) => d.ref)).toEqual(["project:shop"]);
    expect((await publish(["project:shop"])).status).toBe(200);
  });
});

describe("deleting a source", () => {
  it("deletes its entries, flags and pin, and lists grants that stop working, which stay stored", async () => {
    await seed();
    await setGrants(ADA, [at("shop", "*", "mobile"), at("shop", "de-DE")]);
    await call("POST", "/api/service-accounts", {
      name: "Mobile CI",
      grants: [{ project: "shop", source: "mobile", locale: "*", permissions: ["glossary:read"] }],
    });
    expect((await call("POST", "/api/projects/shop/pin", { source: "mobile", release: 1 })).status).toBe(200);
    expect((await call("POST", "/api/projects/shop/pin", { source: "default", release: 1 })).status).toBe(200);
    await db.batch([{ sql: "INSERT INTO reviews (ref, reason, at) VALUES ('term:mobile-de', 'changed', '2026-12-01')" }]);

    await draft({ kind: "project", value: shop({ sources: [DEFAULT] }) });
    const { impact } = await preview(["project:shop"]);
    expect(impact?.entries.map((e) => (e.kind === "term" ? e.value.id : "")).sort()).toEqual(["mobile-de", "mobile-ja"]);
    expect(impact?.pins).toEqual([{ project: "shop", source: "mobile", pin: 1, gone: true, locales: [] }]);
    expect(impact?.reviews.map((f) => f.ref)).toEqual(["term:mobile-de"]);
    expect(impact?.grants.map((g) => g.holder)).toEqual([ADA.email, expect.stringMatching(/^service-account:/)]);
    expect((await publish(["project:shop"])).status).toBe(200);

    const state = await stateOf();
    expect(ids(state)).toEqual(["default-de", "shared", "shared-de", "shop-de", "shop-ja", "www-de"]);
    expect(state.reviews).toEqual([]);
    expect(state.sourceDelivery).toMatchObject([{ project: "shop", source: "default", pin: 1 }]);
    expect(state.retiredSources).toEqual([{ project: "shop", source: "mobile" }]);
    expect(state.people.find((p) => p.email === ADA.email)?.grants).toEqual([
      { project: "shop", source: "mobile", locale: "*" },
      { project: "shop", source: "*", locale: "de-DE" },
    ]);
    // Its releases stay in the history.
    expect(state.releases.filter((r) => r.source === "mobile").map((r) => r.number)).toEqual([1]);
  });

  it("keeps a pin serving a locale one source drops until it moves", async () => {
    await seed();
    await call("POST", "/api/projects/shop/pin", { source: "mobile", release: 1 });
    await draft({ kind: "project", value: shop({ sources: [DEFAULT, { ...MOBILE, locales: ["ja-JP"] }] }) });
    expect((await preview(["project:shop"])).impact?.pins).toEqual([
      { project: "shop", source: "mobile", pin: 1, gone: false, locales: ["de-DE"] },
    ]);
    await publish(["project:shop"]);
    expect((await stateOf()).sourceDelivery).toMatchObject([{ project: "shop", source: "mobile", pin: 1 }]);
  });
  it("leaves a pending request that edits the same project to the usual conflict, without closing or being blocked by it", async () => {
    await seed();
    await draft({ kind: "project", value: shop({ sources: [DEFAULT] }) });
    user = EDITOR;
    const asked = await request(["project:shop"], "Drop mobile");
    user = ADMIN;
    await draft({ kind: "project", value: shop({ sources: [DEFAULT] }) });
    const { impact } = await preview(["project:shop"]);
    expect(impact).toMatchObject({ closes: [], blocks: [] });
    expect((await publish(["project:shop"])).status).toBe(200);
    const stale = await approve(asked);
    expect(stale.status).toBe(409);
    expect(stale.body.error).toMatch(/Someone published over some of these changes/);
    expect((await call("POST", `/api/requests/${asked?.id}/return`, { comment: "Already done" })).status).toBe(200);
  });
});

describe("deleting a project", () => {
  it("deletes every source's entries, drafts and requests inside it, and keeps shared entries, other projects and history", async () => {
    await seed({ sources: [DEFAULT, MOBILE, DOCS] }, [termAt("docs-ja", at("shop", "ja-JP", "docs"))]);
    user = EDITOR;
    await draft(termAt("draft-docs", at("shop", "de-DE", "docs")), termAt("draft-www", at("www", "de-DE")));
    await draft(termAt("req-mobile", MOBILE_JA));
    const inside = await request(["term:req-mobile"], "Inside");
    user = ADMIN;
    const releases = (await stateOf()).releases;

    await call("POST", "/api/drafts", { items: [{ ref: "project:shop", after: null }] });
    const { impact } = await preview(["project:shop"]);
    expect(impact?.removed).toEqual([{ project: "shop", source: "*", locale: "*" }]);
    expect(impact?.drafts.map((d) => d.ref)).toEqual(["term:draft-docs"]);
    expect((await publish(["project:shop"])).status).toBe(200);

    const state = await stateOf();
    expect(state.workspace.projects.shop).toBeUndefined();
    expect(ids(state)).toEqual(["shared", "shared-de", "www-de"]);
    expect(state.drafts.map((d) => d.ref)).toEqual(["term:draft-www"]);
    expect(state.requests.find((r) => r.id === inside?.id)).toMatchObject({
      status: "closed",
      comment: expect.stringMatching(/the project Shop/),
    });
    expect(state.retiredSources.map((r) => r.source).sort()).toEqual(["default", "docs", "mobile"]);
    expect(state.releases.slice(0, releases.length)).toEqual(releases);
    // Its ids stay reserved.
    expect((await draft({ kind: "project", value: shop() })).status).toBe(400);
  });
});

describe("a removal that changes under its preview", () => {
  it("asks to confirm again, for a direct publish and an approval", async () => {
    await seed();
    await draft({ kind: "project", value: shop({ sources: [DEFAULT] }) });
    const { confirm } = await preview(["project:shop"]);
    // Someone pins the source meanwhile.
    await call("POST", "/api/projects/shop/pin", { source: "mobile", release: 1 });
    const stale = await publish(["project:shop"], confirm);
    expect(stale).toEqual({
      status: 409,
      body: { error: "What this removes changed since it was reviewed. Review the new preview and confirm again." },
    });
    expect(ids(await stateOf())).toContain("mobile-de");
    expect((await publish(["project:shop"])).status).toBe(200);
    expect((await stateOf()).sourceDelivery).toEqual([]);

    // The same for an approval: a draft arriving after the request changes what approving it discards.
    await draft({ kind: "project", value: shop({ sources: [DEFAULT], locales: ["ja-JP"] }) });
    user = EDITOR;
    const asked = await request(["project:shop"], "Drop de-DE");
    await draft(termAt("later", DEFAULT_DE));
    user = ADMIN;
    const unconfirmed = await call("POST", `/api/requests/${asked?.id}/approve`, {});
    expect(unconfirmed.status).toBe(409);
    expect(unconfirmed.body.error).toMatch(/What this removes changed/);
    expect((await approve(asked)).status).toBe(200);
    expect((await stateOf()).drafts).toEqual([]);
  });

  it("writes nothing when a draft or request lands inside it during the publish", async () => {
    const late: Change = {
      id: "late",
      ref: "term:late",
      scope: MOBILE_DE,
      before: null,
      after: termAt("late", MOBILE_DE),
      by: EDITOR.email,
      at: "2026-12-22T10:00:00.000Z",
    };
    const lateRequest: ApprovalRequest = {
      id: "late-request",
      by: EDITOR.email,
      at: late.at,
      note: "",
      changes: [late],
      status: "pending",
      settledBy: null,
      settledAt: null,
      comment: "",
      preview: "",
    };
    for (const arrival of [saveDraft(late), saveRequest(lateRequest)]) {
      db = sqlite();
      app = appOn(db);
      await seed();
      await draft({ kind: "project", value: shop({ sources: [DEFAULT] }) });
      const { confirm } = await preview(["project:shop"]);
      const before = await stateOf();
      let armed = true;
      // Lands right after the publish read the drafts and requests it removes.
      const racing: SqlDatabase = {
        all: async (sql, params) => {
          const rows = await db.all(sql, params);
          if (armed && sql.includes("FROM requests")) {
            armed = false;
            await db.batch([arrival]);
          }
          return rows;
        },
        batch: (statements) => db.batch(statements),
      };
      app = appOn(racing);
      const raced = await call("POST", "/api/publish", { drafts: before.drafts, confirm });
      expect(raced.status, arrival.sql).toBe(409);
      expect(raced.body.error).toMatch(/changed while this was being published/);
      app = appOn(db);
      const after = await stateOf();
      expect(after.workspace).toEqual(before.workspace);
      expect(after.releases).toEqual(before.releases);
      expect(after.retiredSources).toEqual([]);
    }
  });

  it("goes ahead when a draft lands outside it during the publish", async () => {
    await seed();
    await draft({ kind: "project", value: shop({ sources: [DEFAULT] }) });
    const { confirm } = await preview(["project:shop"]);
    const outside: Change = {
      id: "o",
      ref: "term:o",
      scope: DEFAULT_DE,
      before: null,
      after: termAt("o", DEFAULT_DE),
      by: EDITOR.email,
      at: "x",
    };
    let armed = true;
    app = appOn({
      all: async (sql, params) => {
        const rows = await db.all(sql, params);
        if (armed && sql.includes("FROM requests")) {
          armed = false;
          await db.batch([saveDraft(outside)]);
        }
        return rows;
      },
      batch: (statements) => db.batch(statements),
    });
    expect((await publish(["project:shop"], confirm)).status).toBe(200);
    expect((await stateOf()).drafts.map((d) => d.ref)).toEqual(["term:o"]);
  });

  it("writes nothing when a request inside it is withdrawn into a newer draft of the same entry during the publish", async () => {
    await seed();
    user = EDITOR;
    await draft({ kind: "term", value: term("mobile-de", MOBILE_DE, "mobile-de", "Erste") });
    const asked = await request(["term:mobile-de"], "First");
    await draft({ kind: "term", value: term("mobile-de", MOBILE_DE, "mobile-de", "Zweite") });
    user = ADMIN;
    await draft({ kind: "project", value: shop({ sources: [DEFAULT] }) });
    const { impact, confirm } = await preview(["project:shop"]);
    expect(impact?.closes.map((r) => r.id)).toEqual([asked?.id]);
    let armed = true;
    app = appOn({
      all: async (sql, params) => {
        const rows = await db.all(sql, params);
        if (armed && sql.includes("FROM requests")) {
          armed = false;
          // Withdrawing merges the request's change into the newer draft, which keeps its id but not its time.
          user = EDITOR;
          const withdrawn = await appOn(db).fetch(
            new Request(`https://constellation.test/api/requests/${asked?.id}/withdraw`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: "{}",
            }),
          );
          user = ADMIN;
          expect(withdrawn.status).toBe(200);
        }
        return rows;
      },
      batch: (statements) => db.batch(statements),
    });
    const raced = await publish(["project:shop"], confirm);
    expect(raced.status).toBe(409);
    app = appOn(db);
    const state = await stateOf();
    expect(state.workspace.projects.shop?.sources).toEqual([DEFAULT, MOBILE]);
    expect(state.drafts.map((d) => d.ref)).toContain("term:mobile-de");
    expect(state.requests.find((r) => r.id === asked?.id)?.status).toBe("withdrawn");
  });

  it("refuses a draft read before a removal published and saved after it", async () => {
    await seed();
    await draft({ kind: "project", value: shop({ sources: [DEFAULT] }) });
    user = EDITOR;
    const asked = await request(["project:shop"], "Drop mobile");
    user = ADMIN;
    const { digest } = await approveDigest(asked);
    let armed = true;
    app = appOn({
      all: async (sql, params) => {
        const rows = await db.all(sql, params);
        if (armed && sql.includes("FROM drafts")) {
          armed = false;
          const approved = await appOn(db).fetch(
            new Request(`https://constellation.test/api/requests/${asked?.id}/approve`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ confirm: digest }),
            }),
          );
          expect(approved.status).toBe(200);
        }
        return rows;
      },
      batch: (statements) => db.batch(statements),
    });
    const late = await draft(termAt("late", MOBILE_DE));
    expect(late.status).toBe(409);
    expect(late.body.error).toMatch(/Someone published while this was being saved/);
    app = appOn(db);
    const state = await stateOf();
    expect(state.drafts).toEqual([]);
    expect(state.retiredSources).toEqual([{ project: "shop", source: "mobile" }]);
  });
});

describe("approving a removal", () => {
  it("rebases a newer project draft without what it removes, keeping its other edits", async () => {
    await seed({ sources: [DEFAULT, { ...MOBILE, locales: ["de-DE", "ja-JP"] }] });
    await draft({ kind: "project", value: shop({ locales: ["de-DE"], sources: [DEFAULT, { ...MOBILE, locales: ["de-DE"] }] }) });
    user = EDITOR;
    const asked = await request(["project:shop"], "Drop ja-JP");
    user = ADMIN;
    await draft({ kind: "project", value: shop({ name: "Shop 2", sources: [DEFAULT, { ...MOBILE, locales: ["de-DE", "ja-JP"] }] }) });
    expect((await approve(asked)).status).toBe(200);
    const [rebased] = (await stateOf()).drafts;
    expect(rebased?.after).toEqual({
      kind: "project",
      value: shop({ name: "Shop 2", locales: ["de-DE"], sources: [DEFAULT, { ...MOBILE, locales: ["de-DE"] }] }),
    });
    expect(rebased?.before).toEqual({
      kind: "project",
      value: shop({ locales: ["de-DE"], sources: [DEFAULT, { ...MOBILE, locales: ["de-DE"] }] }),
    });
    // Publishing it later can't bring ja-JP back.
    expect((await publish(["project:shop"])).status).toBe(200);
    expect((await stateOf()).workspace.projects.shop?.locales).toEqual(["de-DE"]);
  });

  it("needs a fresh confirmation when a request arrives inside the removal after the approval was asked for", async () => {
    await seed();
    await draft({ kind: "project", value: shop({ locales: ["ja-JP"] }) });
    user = EDITOR;
    const asked = await request(["project:shop"], "Drop de-DE");
    user = ADMIN;
    const again = asked;
    // Nothing changed since the request: its own preview confirms it.
    expect(again?.preview).toBe((await approveDigest(again)).digest);
    user = EDITOR;
    await draft(termAt("arrives", MOBILE_DE));
    const newer = await request(["term:arrives"], "Arrived late");
    user = ADMIN;

    const stale = await call("POST", `/api/requests/${again?.id}/approve`, {});
    expect(stale.status).toBe(409);
    expect(stale.body.error).toMatch(/What this removes changed/);
    expect((await stateOf()).requests.find((r) => r.id === newer?.id)?.status).toBe("pending");
    expect((await approve(again)).status).toBe(200);
    const state = await stateOf();
    expect(state.requests.find((r) => r.id === newer?.id)).toMatchObject({ status: "closed", settledBy: ADMIN.email });
    expect(state.requests.find((r) => r.id === again?.id)?.status).toBe("approved");
    expect(state.events.filter((e) => e.requestId === newer?.id && /closed/.test(e.title))).toHaveLength(1);
  });

  it("refuses an approval, even confirmed, when a request arrives spanning the removal", async () => {
    await seed();
    await draft({ kind: "project", value: shop({ locales: ["ja-JP"] }) });
    user = EDITOR;
    const asked = await request(["project:shop"], "Drop de-DE");
    await draft(termAt("arrives-de", SHOP_DE), termAt("arrives-ja", SHOP_JA));
    const spanning = await request(["term:arrives-de", "term:arrives-ja"], "Spans");
    user = ADMIN;
    const refused = await approve(asked);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatch(new RegExp(`${spanning?.id}`));
    expect((await stateOf()).workspace.projects.shop?.locales).toEqual(["de-DE", "ja-JP"]);
  });

  it("drops a newer project draft that only made the change it approves", async () => {
    await seed();
    await draft({ kind: "project", value: shop({ sources: [DEFAULT] }) });
    user = EDITOR;
    const asked = await request(["project:shop"], "Drop mobile");
    user = ADMIN;
    await draft({ kind: "project", value: shop({ sources: [DEFAULT] }) });
    expect((await approve(asked)).status).toBe(200);
    expect((await stateOf()).drafts).toEqual([]);
  });
});

describe("removal at scale", () => {
  it("deletes thousands of entries in a few statements, each within D1's 100 parameters", async () => {
    await seed();
    const rows = Array.from({ length: 3000 }, (_, i) => {
      const entity = termAt(`bulk-${i}`, i % 2 ? MOBILE_DE : MOBILE_JA);
      return {
        sql: "INSERT INTO entities (ref, position, entity) VALUES (?, ?, ?)",
        params: [`term:bulk-${i}`, 1000 + i, JSON.stringify(entity)],
      };
    });
    await db.batch(rows);
    await draft({ kind: "project", value: shop({ sources: [DEFAULT] }) });
    const { impact, confirm } = await preview(["project:shop"]);
    expect(impact?.entries).toHaveLength(3002);
    const batches: { sql: string; params?: unknown[] }[][] = [];
    app = appOn({ all: (sql, params) => db.all(sql, params), batch: (s) => (batches.push(s), db.batch(s)) });
    expect((await publish(["project:shop"], confirm)).status).toBe(200);
    const write = batches.at(-1) ?? [];
    expect(write.length).toBeLessThan(30);
    expect(Math.max(...write.map((s) => s.params?.length ?? 0))).toBeLessThanOrEqual(100);
    expect(ids(await stateOf())).toEqual(["default-de", "shared", "shared-de", "shop-de", "shop-ja", "www-de"]);
  });
});

describe("a service account's request racing a removal", () => {
  it("is refused and writes nothing when a removal publishes between its reads and its write", async () => {
    await seed();
    const { body } = await call("POST", "/api/service-accounts", {
      name: "Translator bot",
      grants: [{ project: "shop", source: "*", locale: "*", permissions: ["glossary:draft"] }],
      key: { name: "First key" },
    });
    const bearer = { authorization: `Bearer ${String((body.key as { secret: string }).secret)}` };
    await draft({ kind: "project", value: shop({ sources: [DEFAULT] }) });
    const { confirm } = await preview(["project:shop"]);
    const before = await stateOf();
    let armed = true;
    const racing: SqlDatabase = {
      all: (sql, params) => db.all(sql, params),
      batch: async (statements) => {
        // The removal of the source it writes to lands after the request read everything, before it writes.
        if (armed && statements.some((st) => st.sql.includes("INSERT INTO requests"))) {
          armed = false;
          app = appOn(db);
          expect((await publish(["project:shop"], confirm)).status).toBe(200);
        }
        return db.batch(statements);
      },
    };
    app = appOn(racing);
    const raced = await call("POST", "/api/v1/requests", { items: [{ after: termAt("bot-mobile", MOBILE_DE) }], note: "Bot" }, bearer);
    expect(armed).toBe(false);
    expect(raced.status).toBe(409);
    expect(raced.body.error).toMatch(/Someone published while this was being saved/);
    app = appOn(db);
    const after = await stateOf();
    expect(after.requests).toEqual([]);
    expect(after.events.filter((e) => e.type === "request")).toEqual([]);
    expect(after.workspace.projects.shop?.sources).toEqual([DEFAULT]);
    expect(before.requests).toEqual([]);
  });
});

describe("releases of a removal", () => {
  it("records the locales a publish changed and the ones it dropped from the same source", async () => {
    await seed();
    await draft(termAt("mobile-ja-new", MOBILE_JA), {
      kind: "project",
      value: shop({ sources: [DEFAULT, { ...MOBILE, locales: ["ja-JP"] }] }),
    });
    expect((await publish(["project:shop", "term:mobile-ja-new"])).status).toBe(200);
    const releases = (await stateOf()).releases.filter((r) => r.source === "mobile");
    expect(releases.map((r) => [r.number, r.locales, r.dropped])).toEqual([
      [1, ["de-DE", "ja-JP"], []],
      [2, ["ja-JP"], ["de-DE"]],
    ]);
    // The default source keeps both locales and has nothing new to release.
    expect((await stateOf()).releases.filter((r) => r.project === "shop" && r.source === "default").map((r) => r.number)).toEqual([1]);
  });
});

describe("inflection rules", () => {
  it("stay, with their drafts and requests, when a removal takes the last project using their language", async () => {
    await seed({}, [{ kind: "inflection", value: inflection("ja", { suffixes: [["", "tachi"]] }) }]);
    user = EDITOR;
    await draft({ kind: "inflection", value: inflection("ja", { words: [["子供", "子供たち"]] }) });
    const asked = await request(["inflection:ja"], "Japanese words");
    user = ADMIN;
    await draft({ kind: "inflection", value: inflection("ja", { suffixes: [["", "ra"]] }) });
    await draft({ kind: "project", value: shop({ locales: ["de-DE"] }) });
    const { impact } = await preview(["project:shop"]);
    expect(impact?.removed).toEqual([{ project: "shop", source: "*", locale: "ja-JP" }]);
    expect(impact?.entries.map((e) => e.kind)).toEqual(["term", "term"]);
    expect([impact?.drafts, impact?.closes, impact?.blocks]).toEqual([[], [], []]);
    expect((await publish(["project:shop"])).status).toBe(200);

    const state = await stateOf();
    expect(state.workspace.inflections).toEqual([inflection("ja", { suffixes: [["", "tachi"]] })]);
    expect(state.drafts.map((d) => d.ref)).toEqual(["inflection:ja"]);
    expect(state.requests.find((r) => r.id === asked?.id)?.status).toBe("pending");
    expect((await approve(asked)).status).toBe(200);
  });
});

describe("withinRemoved", () => {
  it("matches the layers inRemoved does", async () => {
    const sql = sqlite();
    const scopes = ["shop", "www", "shared"].flatMap((p) =>
      ["all", "default", "mobile"].flatMap((source) => ["global", "de-DE", "ja-JP"].map((locale) => ({ project: p, source, locale }))),
    );
    const removals = [
      [{ project: "shop", source: "*", locale: "*" }],
      [{ project: "shop", source: "mobile", locale: "*" }],
      [{ project: "shop", source: "*", locale: "de-DE" }],
      [{ project: "shop", source: "mobile", locale: "de-DE" }],
      [
        { project: "shop", source: "mobile", locale: "*" },
        { project: "www", source: "*", locale: "ja-JP" },
      ],
    ];
    for (const removed of removals) {
      const field = (k: string) => `json_extract(s.value, '$.${k}')`;
      const matched = await sql.all(
        `SELECT s.value AS scope FROM json_each(?) AS s WHERE ${withinRemoved(field("project"), field("source"), field("locale"))}`,
        [JSON.stringify(scopes), JSON.stringify(removed)],
      );
      expect(matched.map((r) => JSON.parse(String(r.scope)))).toEqual(scopes.filter((s) => inRemoved(removed, s)));
    }
  });
});
