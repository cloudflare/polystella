// Web APIs only: tests/route-flows.test.ts runs this on the source with SQLite, and tests/workerd/route-flows.test.ts on the
// built package with D1 and R2.
//
// What the route table's one request per route can't show: every route doing its work, with what it writes, and the answers
// that need real data (conflicts, grants, repeats, cookies). The steps run in order, each on what the ones before left.
import { beforeAll, describe, expect, it, vi } from "vitest";

import { builtInFormats } from "../../src/formats.js";
import type { Constellation, ConstellationOptions } from "../../src/server/index.js";
import { sha256 } from "../../src/sha256.js";
import { Authenticator, type Options } from "./authenticator.js";
import {
  ADMIN,
  BROKE,
  type Cell,
  type Harness,
  JSON_HEADERS,
  NOBODY,
  NO_KEY,
  OLD_PAGE,
  ORIGIN,
  type RouteHost,
  SIGN_IN,
  SUBJECT,
  type Sent,
  WRONG_KEY,
  fail,
  harness,
  line,
  ok,
} from "./route-harness.js";
import { conforming } from "./conforming.js";

/** Holds pt-PT of the bookshop and nothing else. */
const EDITOR = "roberta@example.com";

const OVERVIEW = ok(
  "credentials,database,drafts,events,formats,layers,me,modelPrices,modelSettings,models,people,publish,releases,requests,retiredSources,reviews,serviceAccounts,signIn,sourceDelivery,sourcesWithEntries,workspace",
);
const SAVED = "drafts,gone,layers,publish,sourcesWithEntries";
const BUNDLE: Cell = { ...ok("locales,project,release,source"), writes: ["+events", "+source_delivery"] };
const overview = (...writes: string[]): Cell => ({ ...OVERVIEW, writes });
const at = (project: string, locale = "global", source = "all") => ({ project, source, locale });
const term = (id: string, scope: ReturnType<typeof at>, source: string, translation: string) => ({
  kind: "term",
  value: { id, scope, source, translation },
});
const dnt = (id: string, text: string) => ({ kind: "dnt", value: { id, scope: at("shared"), term: text } });
const rule = (id: string, scope: ReturnType<typeof at>) => ({
  kind: "rule",
  value: { id, ruleId: id, scope, category: id, instruction: "Be brief.", send: "always", terms: [], pattern: "" },
});

type Body = Record<string, unknown>;

export function defineRouteFlowsScenario(host: RouteHost, where: string): void {
  const checked: RouteHost = { ...host, createConstellation: conforming(host.createConstellation, "workspace") };
  describe(`every route doing its work ${where}`, () => {
    let h: Harness;
    let app: Constellation;
    let key: string;
    let got: string[] = [];
    let want: string[] = [];
    /** While set, the translator doesn't answer until it resolves. */
    let held: Promise<void> | undefined;
    let translating: (() => void) | undefined;

    const options: Partial<ConstellationOptions> = {
      // No built-in format imports, so this one stands in for a deployment's own.
      formats: [
        ...builtInFormats,
        {
          id: "terms",
          label: "Terms",
          import: ({ content, target }) =>
            content.split("\n").map((text) => ({ kind: "dnt", value: { id: text, scope: target, term: text } })),
        },
      ],
      models: { available: [{ id: "alpha" }] },
      modelPrices: { workersAI: { binding: { models: async () => [] } } },
      translator: (modelId) => ({
        modelId,
        async translate(_system, prompt) {
          translating?.();
          await held;
          const ids = [...prompt.matchAll(/^@@([^@\n]+)@@$/gm)].map((m) => m[1]);
          return ids.map((id) => `@@${id}@@\nOlá\n`).join("\n");
        },
      }),
    };

    beforeAll(async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      h = harness(checked);
      app = h.app(options);
      ({ key } = await h.seed(app));
    });

    const person = (email = ADMIN) => ({ "x-test-person": email });
    const machine = (secret = key) => ({ authorization: `Bearer ${secret}` });

    /** Sends one request and notes what came back next to `cell`. A body makes it a POST. */
    async function step(
      cell: Cell,
      route: string,
      path: string,
      body?: unknown,
      {
        as = person() as Record<string, string>,
        on = app,
        method = body === undefined ? "GET" : "POST",
        writes = [] as string[],
        account = false,
        headers = {} as Record<string, string>,
        signal = undefined as AbortSignal | undefined,
      } = {},
    ): Promise<Body> {
      const sent: Sent = { method, path, headers: { ...as, ...headers }, signal };
      if (body !== undefined) {
        sent.headers = { "content-type": "application/json", ...sent.headers };
        sent.body = JSON.stringify(body);
      }
      const answer = await h.ask(on, sent);
      const name = `${method} ${path.replace(/[0-9a-f-]{36}/g, "ID")}:`;
      got.push(`${name} ${answer.line}`);
      want.push(`${name} ${line(cell, route, { writes, account })}`);
      return answer.body;
    }
    /** Compares the steps since the last check. */
    function check(): void {
      const [answers, expected] = [got, want];
      [got, want] = [[], []];
      expect(answers).toEqual(expected);
    }

    /** The drafts as someone who just opened them sends them back. */
    const draftsNamed = async (...refs: string[]) => {
      const { layers } = (await h.must(app, "/api/drafts")) as { layers: { drafts: [string, string][] }[] };
      const versions = new Map(layers.flatMap((layer) => layer.drafts));
      return refs.map((ref) => ({ ref, version: versions.get(ref) ?? "no draft" }));
    };
    async function save(entity: Body, as = person(), writes: string[] = []): Promise<string> {
      const answer = await step(
        { ...ok(SAVED), writes: ["+drafts", "+publishes", ...writes] },
        "/api/drafts",
        "/api/drafts",
        saving(entity),
        { as },
      );
      return String((answer.drafts as Body[] | undefined)?.[0]?.ref);
    }
    const saving = (after: Body, base: Body | null = null) => ({ items: [{ after, base }] });
    /** Cuts a release with one more entry, outside the steps a test looks at. */
    async function publishNow(entity: ReturnType<typeof rule> | ReturnType<typeof dnt>): Promise<void> {
      await h.must(app, "/api/drafts", saving(entity));
      const preview = await h.must(app, "/api/preview", { drafts: await draftsNamed(`${entity.kind}:${entity.value.id}`) });
      await h.must(app, "/api/publish?answer=overview", preview.publish);
    }

    it("saves, lists, previews, publishes and discards drafts", async () => {
      await save(dnt("d3", "Gadget"));
      await step({ ...ok(SAVED), writes: ["+drafts", "+publishes"] }, "/api/drafts", "/api/drafts", saving(dnt("d5", "Widget")));
      await step(
        {
          ...fail(409, "Someone else changed this since you opened it. Nothing was saved."),
          says: `409 "Someone else changed this since you opened it. Nothing was saved." {${SAVED}}`,
        },
        "/api/drafts",
        "/api/drafts",
        saving(dnt("d5", "Widgets"), dnt("d5", "Never seen") as Body),
      );
      await step(OLD_PAGE, "/api/drafts", "/api/drafts", { items: [{ after: dnt("d6", "Old tab") }] });
      const named = await step(ok("headlines"), "/api/drafts/headlines", "/api/drafts/headlines", { refs: ["dnt:d3"] });
      expect(named.headlines).toMatchObject([{ ref: "dnt:d3", kind: "New term", title: "Gadget", by: ADMIN }]);
      const discard = { drafts: await draftsNamed("dnt:d5") };
      await step(overview("+drafts", "-drafts"), "/api/drafts/discard", "/api/drafts/discard?answer=overview", discard);
      await step(OLD_PAGE, "/api/drafts/discard", "/api/drafts/discard", discard);

      const drafts = await draftsNamed("dnt:d3");
      const preview = await step(ok("conflicts,discarded,lines,publish,request,sources,titles,unchanged"), "/api/preview", "/api/preview", {
        drafts,
      });
      await step(
        fail(409, "Someone else published since you opened this. Check what it does now, then try again.", "PUBLISHED_SINCE"),
        "/api/publish",
        "/api/publish?answer=overview",
        { drafts, fingerprint: "0.stale" },
      );
      await step(
        fail(409, "This isn't what the preview showed. Check the new preview, then try again."),
        "/api/publish",
        "/api/publish?answer=overview",
        { drafts, fingerprint: "9.other" },
      );
      const noStore = h.app({ ...options, snapshots: { put: () => Promise.reject(new Error("full")), get: h.snapshots.get } });
      await step(BROKE, "/api/publish", "/api/publish?answer=overview", preview.publish, { on: noStore });
      await step(
        overview("+drafts", "+entities", "+events", "+publishes", "+releases", "+snapshot", "-drafts", "-reviews"),
        "/api/publish",
        "/api/publish?answer=overview",
        preview.publish,
      );
      check();
    });

    it("opens, withdraws, returns and approves requests", async () => {
      const ask = async (entity: Body) => {
        const ref = await save(entity);
        await step(overview("+drafts", "+events", "+publishes", "+requests", "-drafts"), "/api/requests", "/api/requests?answer=overview", {
          drafts: await draftsNamed(ref),
          note: "please",
        });
        const { requests } = (await h.must(app, "/api/overview")) as { requests: { id: string; status: string }[] };
        return String(requests.find((r) => r.status === "pending")?.id);
      };
      const settle = (id: string, verb: string) => `/api/requests/${id}/${verb}?answer=overview`;
      const statuses = async (ids: string[]) => {
        const { requests } = (await h.must(app, "/api/overview")) as { requests: { id: string; status: string }[] };
        return ids.map((id) => requests.find((r) => r.id === id)?.status);
      };

      const OPENED = ok("at,by,changes,comment,id,note,preview,settledAt,settledBy,status");
      const first = await ask(dnt("r1", "Sprocket"));
      await step(OPENED, "/api/requests/{id}", `/api/requests/${first}`);
      await step(overview("+drafts", "+events", "+requests"), "/api/requests/{id}/withdraw", settle(first, "withdraw"), {});
      const closed = fail(409, "This request is already closed", "REQUEST_CLOSED");
      await step(OPENED, "/api/requests/{id}", `/api/requests/${first}`);
      await step(closed, "/api/requests/{id}/approve", settle(first, "approve"), {});

      const second = await ask(dnt("r2", "Cog"));
      await step(overview("+drafts", "+events", "+requests"), "/api/requests/{id}/return", settle(second, "return"), {
        comment: "Not yet",
      });

      const third = await ask(dnt("r3", "Gear"));
      await step(
        overview("+drafts", "+entities", "+events", "+publishes", "+releases", "+requests", "+snapshot", "-reviews"),
        "/api/requests/{id}/approve",
        settle(third, "approve"),
        {},
      );
      expect(await statuses([first, second, third])).toEqual(["withdrawn", "changes", "approved"]);
      check();
    });

    it("imports, exports and changes settings", async () => {
      const content = { format: "terms", scope: at("bookshop", "pt-PT"), content: "Anvil" };
      await step(
        { ...ok(`conflicts,${OVERVIEW.says.slice(5, -1)},imported,theirs`.split(",").sort().join(",")), writes: ["+drafts", "+publishes"] },
        "/api/import",
        "/api/import?answer=overview",
        content,
      );
      await step(
        fail(400, "No format nope that can export", "INVALID_REQUEST"),
        "/api/export",
        "/api/export?format=nope&project=bookshop&locale=pt-PT",
      );

      const pin = "/api/projects/bookshop/pin?answer=overview";
      await publishNow(dnt("p1", "Pulley"));
      await step(overview("+events", "+source_delivery"), "/api/projects/{project}/pin", pin, { source: "default", release: 1 });
      // The pin is what a download gets, though a later release exists.
      expect(await h.must(app, "/api/v1/glossaries/bookshop/default", undefined, machine())).toMatchObject({ release: 1 });
      await step(fail(400, "Bookshop · Default has no release 99"), "/api/projects/{project}/pin", pin, { source: "default", release: 99 });
      await step(fail(404, "No project called nope"), "/api/projects/{project}/pin", "/api/projects/nope/pin?answer=overview", {
        source: "default",
        release: null,
      });
      await h.must(app, pin, { source: "default", release: null });
      const editor = { email: EDITOR, name: "Roberta", grants: [at("bookshop", "pt-PT", "*")] };
      await step(overview("+events", "+people"), "/api/people", "/api/people?answer=overview", editor);

      await h.db.batch([{ sql: "INSERT INTO reviews (ref, reason, at) VALUES ('dnt:d1', 'parent changed', 'now')" }]);
      const flags = { flags: [{ ref: "dnt:d1", at: "now" }] };
      await step(overview("+events", "-reviews"), "/api/reviews/keep", "/api/reviews/keep?answer=overview", flags);
      await step(
        fail(409, "This review changed since you looked. Reload and check it again."),
        "/api/reviews/keep",
        "/api/reviews/keep?answer=overview",
        {
          flags: [{ ref: "dnt:gone", at: "now" }],
        },
      );

      const models = "/api/model-settings?answer=overview";
      const chosen = { scope: at("shared"), settings: { chain: ["alpha"] } };
      await step(overview("+events", "+model_setting_changes", "+model_settings"), "/api/model-settings", models, chosen);
      await step(
        fail(409, "Someone changed the model settings for Global since you loaded them. Reload and try again."),
        "/api/model-settings",
        models,
        chosen,
      );
      await step(overview("+events", "+model_prices"), "/api/model-prices", "/api/model-prices?answer=overview", {
        model: "alpha",
        price: { inputPerMillion: 1, outputPerMillion: 2 },
      });
      await h.forget();
      const refresh = "/api/model-prices/refresh";
      await step(
        { ...ok("failed"), writes: ["+events", "+model_price_refreshes", "+model_prices", "~model_price_refreshes"] },
        refresh,
        refresh,
        {},
        {
          writes: ["+people"],
        },
      );
      await step(
        {
          says: '429 "Prices were just updated. Try again in N seconds." <cache-control: no-store; content-type: application/json; charset=utf-8; retry-after: N>',
        },
        refresh,
        refresh,
        {},
        { writes: ["+model_price_refreshes"] },
      );
      check();
    });

    it("manages service accounts, their keys and identities", async () => {
      const created = await step(
        { ...ok("id,key"), writes: ["+credentials", "+events", "+service_accounts"] },
        "/api/service-accounts",
        "/api/service-accounts",
        { name: "Reader", grants: [], key: { name: "CI" } },
      );
      const path = `/api/service-accounts/${String(created.id)}`;
      const route = "/api/service-accounts/{id}";
      await step(overview("+events", "~service_accounts"), route, `${path}?answer=overview`, {
        name: "Reads",
        grants: [],
        disabled: false,
      });
      const added = await step({ ...ok("id,secret"), writes: ["+credentials", "+events"] }, `${route}/keys`, `${path}/keys`, {
        name: "Second",
      });
      const identity = { name: "Ci", subject: `${"c".repeat(32)}.access` };
      await step(overview("+credentials", "+events"), `${route}/identities`, `${path}/identities?answer=overview`, identity);
      await step(
        { ...fail(409, "That machine identity is already linked. Revoke that link first."), writes: ["+credentials", "+events"] },
        `${route}/identities`,
        `${path}/identities?answer=overview`,
        identity,
      );
      const revoke = `${path}/credentials/${String(added.id)}/revoke?answer=overview`;
      await step(overview("+events", "~credentials"), `${route}/credentials/{credential}/revoke`, revoke, {});
      await step(fail(409, "This is already revoked"), `${route}/credentials/{credential}/revoke`, revoke, {});
      const glossary = "/api/v1/glossaries/{project}/{source}";
      const address = "/api/v1/glossaries/bookshop/default";
      await step(NO_KEY, glossary, address, undefined, { as: machine(String(added.secret)) });
      await step(NO_KEY, glossary, address, undefined, { as: machine(WRONG_KEY) });
      // A key counts alone: a wrong one never falls back to the machine identity, and workspace routes never read it.
      await step(NO_KEY, glossary, address, undefined, { as: { ...machine(WRONG_KEY), "x-test-machine": SUBJECT } });
      await step(
        overview("+people", "+model_price_refreshes", "+model_prices", "~model_price_refreshes"),
        "/api/overview",
        "/api/overview",
        undefined,
        {
          as: await h.forget().then(() => ({ ...person(), ...machine(WRONG_KEY) })),
        },
      );

      // An account with no grants: every refusal comes from its grants, after its key was taken.
      const without = { as: machine(String((created.key as Body).secret)) };
      await step(
        fail(404, "No glossary bookshop/default for this service account"),
        "/api/v1/glossaries/{project}/{source}",
        "/api/v1/glossaries/bookshop/default",
        undefined,
        { ...without, writes: ["~credentials"] },
      );
      await step(
        fail(403, "This service account can't draft dnt:m0"),
        "/api/v1/requests",
        "/api/v1/requests",
        saving(dnt("m0", "Bolt")),
        without,
      );
      await step(
        {
          ...fail(403, "Name a project and a content source that this service account may translate", "SOURCE_NOT_AVAILABLE"),
          log: "translation=SOURCE_NOT_AVAILABLE",
        },
        "/api/v1/translate",
        "/api/v1/translate",
        { project: "bookshop", content: "Hello", targetLocales: ["pt-PT"] },
        without,
      );
      check();
    });

    it("answers a service account: requests, translations, repeats", async () => {
      const own = { as: machine(), account: true };
      const published = rule("known", at("bookshop", "pt-PT"));
      await publishNow(published);
      const grants = [{ project: "bookshop", source: "*", locale: "*", permissions: ["glossary:draft"] }];
      const second = await h.must(app, "/api/service-accounts", { name: "Other", grants, key: { name: "CI" } });
      await h.forget();
      const request = await step(
        { ...ok("id,status"), writes: ["+events", "+publishes", "+requests", "~credentials"] },
        "/api/v1/requests",
        "/api/v1/requests",
        saving(rule("m1", at("bookshop", "pt-PT"))),
        own,
      );
      const withdraw = `/api/v1/requests/${String(request.id)}/withdraw`;
      // Another account can't touch it, and hears what it would about a request that isn't there.
      await step(
        fail(404, "This service account has no such request"),
        "/api/v1/requests/{id}/withdraw",
        withdraw,
        {},
        {
          as: machine((second.key as { secret: string }).secret),
          writes: ["~credentials"],
        },
      );
      await step({ ...ok("id,status"), writes: ["+events", "+requests"] }, "/api/v1/requests/{id}/withdraw", withdraw, {}, own);
      await step(fail(409, "This request is already closed", "REQUEST_CLOSED"), "/api/v1/requests/{id}/withdraw", withdraw, {}, own);
      await step(
        fail(400, "Nothing to request: every item matches what's published"),
        "/api/v1/requests",
        "/api/v1/requests",
        saving(published),
        own,
      );

      const route = "/api/v1/translate";
      const hello = { project: "bookshop", content: "Hello", targetLocales: ["pt-PT"] };
      const refresh = ["+model_price_refreshes"];
      const done: Cell = { ...ok("requestId,results,status,usage"), writes: refresh, log: "translation=success" };
      const first = await step({ ...done, writes: [...refresh, "+model_prices", "~model_price_refreshes"] }, route, route, hello, own);
      expect(first.results).toMatchObject({ "pt-PT": { status: "success", content: "Olá", modelsUsed: ["alpha"] } });
      const keyed = { ...own, headers: { "idempotency-key": "once" } };
      await step(
        { ...done, writes: [...refresh, "+translation_replays", "-translation_replays", "~translation_replays"] },
        route,
        route,
        hello,
        keyed,
      );
      await step(
        { ...ok(`${done.says.slice(5, -1)},replayOf`.split(",").sort().join(",")), writes: refresh, log: "translation=replay" },
        route,
        route,
        hello,
        keyed,
      );
      await step(
        {
          ...fail(409, "This Idempotency-Key was sent with another request. Send this one with a new key", "IDEMPOTENCY_KEY_REUSED"),
          log: "translation=IDEMPOTENCY_KEY_REUSED",
        },
        route,
        route,
        { ...hello, content: "Bye" },
        keyed,
      );

      // A second request with the key of one that still runs.
      let release = () => {};
      held = new Promise((resolve) => (release = resolve));
      const started = new Promise<void>((resolve) => (translating = resolve));
      const running = app.fetch(
        new Request(`${ORIGIN}${route}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...machine(), "idempotency-key": "twice" },
          body: JSON.stringify(hello),
        }),
      );
      await started;
      await step(
        {
          says: '409 "A request with this Idempotency-Key is still running. Send the same request again in a few seconds" [REQUEST_IN_PROGRESS] <cache-control: no-store; content-type: application/json; charset=utf-8; retry-after: 5>',
          log: "translation=REQUEST_IN_PROGRESS",
        },
        route,
        route,
        hello,
        { ...own, headers: { "idempotency-key": "twice" } },
      );
      release();
      [held, translating] = [undefined, undefined];
      expect((await running).status).toBe(200);

      const gone: Cell = { ...fail(499, "The caller cancelled the request", "CANCELLED"), log: "translation=CANCELLED" };
      await step(gone, route, route, hello, { as: machine(), signal: AbortSignal.abort() });
      // Leaving while the body is still arriving, and while the model is answering.
      const upload = new AbortController();
      const stalled = new ReadableStream<Uint8Array>({ pull: () => new Promise<void>(() => upload.abort()) }, { highWaterMark: 0 });
      const sending = {
        method: "POST",
        path: route,
        headers: { "content-type": "application/json", ...machine() },
        body: stalled,
        signal: upload.signal,
      };
      expect((await h.ask(app, sending)).line).toBe(line(gone, route, { account: true }));
      const calling = new AbortController();
      held = new Promise(() => {});
      translating = () => calling.abort();
      await h.forget();
      await step({ ...gone, log: "translation=cancelled" }, route, route, hello, {
        ...own,
        writes: ["~credentials"],
        signal: calling.signal,
      });
      [held, translating] = [undefined, undefined];
      check();
    });

    it("lets a person do what their grants cover, and no more", async () => {
      const editor = { as: person(EDITOR) };
      await h.must(app, "/api/people?answer=overview", { email: EDITOR, name: "Roberta", grants: [at("bookshop", "pt-PT", "*")] });
      const other = fail(403, "You can't publish to bookshop:all:fr-FR. Request approval instead.");
      const mine = await save(term("e1", at("bookshop", "pt-PT"), "Cart", "Carrinho"), person(EDITOR));
      const theirs = await save(term("e2", at("bookshop", "fr-FR"), "Cart", "Panier"), person(EDITOR));
      const publish = async (ref: string) => {
        const drafts = await draftsNamed(ref);
        return (await h.must(app, "/api/preview", { drafts })).publish as Body;
      };
      await step(other, "/api/publish", "/api/publish?answer=overview", await publish(theirs), editor);
      await step(
        overview("+drafts", "+entities", "+events", "+publishes", "+releases", "+snapshot", "-drafts", "-reviews"),
        "/api/publish",
        "/api/publish?answer=overview",
        await publish(mine),
        editor,
      );
      await step(
        fail(403, "You can't change how bookshop/default is delivered"),
        "/api/projects/{project}/pin",
        "/api/projects/bookshop/pin?answer=overview",
        { source: "default", release: null },
        editor,
      );
      await step(
        fail(403, "You can't change model settings for Global: that needs publish rights on it"),
        "/api/model-settings",
        "/api/model-settings?answer=overview",
        { scope: at("shared"), settings: null, revision: 1 },
        editor,
      );
      await h.db.batch([{ sql: "INSERT OR REPLACE INTO reviews (ref, reason, at) VALUES ('dnt:d1', 'parent changed', 'x')" }]);
      await step(
        fail(403, "You can't publish to shared:all:global, so you can't keep these entries."),
        "/api/reviews/keep",
        "/api/reviews/keep?answer=overview",
        { flags: [{ ref: "dnt:d1", at: "x" }] },
        editor,
      );
      await step(
        fail(403, "Only admins can manage people"),
        "/api/people",
        "/api/people?answer=overview",
        { email: EDITOR, name: "R", grants: [] },
        editor,
      );

      await h.must(app, "/api/requests?answer=overview", { drafts: await draftsNamed(theirs) });
      const { requests } = (await h.must(app, "/api/overview")) as { requests: { id: string; status: string }[] };
      const id = String(requests.find((r) => r.status === "pending")?.id);
      await step(other, "/api/requests/{id}/approve", `/api/requests/${id}/approve?answer=overview`, {}, editor);
      await step(other, "/api/requests/{id}/return", `/api/requests/${id}/return?answer=overview`, {}, editor);
      await step(
        fail(403, "Only the person who asked can withdraw a request"),
        "/api/requests/{id}/withdraw",
        `/api/requests/${id}/withdraw?answer=overview`,
        {},
        editor,
      );
      check();
    });

    it("reads every layer asked for", async () => {
      const path = "/api/glossary?layer=shared:all:global&layer=bookshop:all:pt-PT";
      const answer = await h.ask(app, { path, headers: person() });
      expect(Object.keys(answer.body.layers as Body)).toEqual(["shared:all:global", "bookshop:all:pt-PT"]);
    });

    it("answers 410 for a deleted source to the accounts that could read it", async () => {
      const state = (await h.must(app, "/api/overview")) as { workspace: { projects: Record<string, Body> } };
      const project = state.workspace.projects.bookshop as Body & { sources: Body[] };
      const before = { kind: "project", value: project };
      const after = { kind: "project", value: { ...project, sources: project.sources.slice(0, 1) } };
      await h.must(app, "/api/drafts", saving(after, before));
      const preview = await h.must(app, "/api/preview", { drafts: await draftsNamed("project:bookshop") });
      await h.must(app, "/api/publish?answer=overview", preview.publish);
      const route = "/api/v1/glossaries/{project}/{source}";
      await h.forget();
      await step(fail(410, "bookshop/help was deleted"), route, "/api/v1/glossaries/bookshop/help", undefined, {
        as: machine(),
        account: true,
        writes: ["~credentials"],
      });
      await step(NO_KEY, route, "/api/v1/glossaries/bookshop/help", undefined, { as: {} });
      check();
    });

    it("tells a person there is no room left, and a service account only that something went wrong", async () => {
      const full = () => Promise.reject(new Error("database or disk is full"));
      const noRoom = h.recording({
        all: h.db.all.bind(h.db),
        batch: (statements) => (statements.some((s) => /^\s*CREATE/.test(s.sql)) ? h.db.batch(statements) : full()),
      });
      const packed = h.app({ ...options, db: noRoom });
      const no = fail(
        507,
        "Constellation has no room left, so this wasn't saved. Discard drafts nobody needs, or ask an admin to make room.",
      );
      const unsaved = { ...no, writes: ["+drafts", "+people", "+publishes"], log: "error" };
      await step(unsaved, "/api/drafts", "/api/drafts", saving(dnt("full", "Full")), { on: packed });
      await h.forget();
      const unasked = { ...BROKE, writes: ["+events", "+publishes", "+requests", "~credentials"] };
      await step(unasked, "/api/v1/requests", "/api/v1/requests", saving(rule("full", at("bookshop", "pt-PT"))), {
        on: packed,
        as: machine(),
        account: true,
      });
      // Not being able to record a use or a download doesn't stop it.
      await h.forget();
      await step(
        { ...BUNDLE, writes: ["+events", "+source_delivery", "~credentials"], log: "error" },
        "/api/v1/glossaries/{project}/{source}",
        "/api/v1/glossaries/bookshop/default",
        undefined,
        {
          on: packed,
          as: machine(),
          account: true,
        },
      );
      // A read never says there is no room.
      const unreadable = h.app({
        ...options,
        db: h.recording({ all: (sql, p) => (/\bdrafts\b/.test(sql) ? full() : h.db.all(sql, p)), batch: (s) => h.db.batch(s) }),
      });
      await step({ ...BROKE, writes: ["+people"] }, "/api/drafts", "/api/drafts", undefined, { on: unreadable });
      // Sign-in links are writes of a person too.
      await h.db.batch([
        {
          sql: "INSERT OR REPLACE INTO sessions (hash, email, expires_at) VALUES (?, ?, ?)",
          params: [await sha256("full"), ADMIN, "2999-01-01T00:00:00.000Z"],
        },
      ]);
      const signedInWhenFull = h.app({ ...options, identity: host.passkeys({ origin: ORIGIN }), db: noRoom });
      await step(
        { ...no, writes: ["+events", "+people", "+sign_in_links", "-sign_in_links"], log: "error" },
        "/api/auth/links",
        "/api/auth/links",
        { email: NOBODY },
        { on: signedInWhenFull, as: { cookie: "__Host-constellation-session=full" } },
      );
      check();
    });

    it("sets up, signs in, invites and removes people with passkeys, setting and clearing the cookie", async () => {
      const on = h.app({ ...options, identity: host.passkeys({ origin: ORIGIN }) });
      await h.db.batch([{ sql: "DELETE FROM passkeys" }]);
      const session =
        "200 {ok} <cache-control: no-store; content-type: application/json; charset=utf-8; set-cookie: __Host-constellation-session=TOKEN; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000; Secure>";
      const route = (name: string) => `/api/auth/${name}`;
      const anyone = { on, as: {} };
      const send = async (name: string, body: unknown, headers: Record<string, string> = {}) =>
        on.fetch(
          new Request(`${ORIGIN}${route(name)}`, {
            method: "POST",
            headers: { "content-type": "application/json", ...headers },
            body: JSON.stringify(body),
          }),
        );
      const optionsFor = async (body: unknown) => ((await (await send("register/options", body)).json()) as { options: Options }).options;

      expect(await step(ok("setup"), route("status"), route("status"), undefined, anyone)).toEqual({ setup: true });
      await step(
        fail(403, "Use the email of one of the admins set on the server"),
        route("register/options"),
        route("register/options"),
        { email: NOBODY },
        anyone,
      );
      await step(
        { ...ok("options"), writes: ["+challenges", "-challenges"] },
        route("register/options"),
        route("register/options"),
        { email: ADMIN },
        anyone,
      );
      const device = await Authenticator.create();
      const credential = await device.register(await optionsFor({ email: ADMIN }), ORIGIN);
      await step(
        { says: session, writes: ["+passkeys", "+people", "+sessions", "-challenges", "-sessions"] },
        route("register/verify"),
        route("register/verify"),
        { credential },
        anyone,
      );
      await step(
        fail(409, "Constellation is already set up. Sign in instead."),
        route("register/options"),
        route("register/options"),
        { email: ADMIN },
        anyone,
      );
      const challenge = ((await (await send("sign-in/options", {})).json()) as { options: Options }).options;
      const signedIn = await send("sign-in/verify", {
        credential: await device.signIn(challenge, { origin: ORIGIN, rpId: "constellation.test" }),
      });
      const cookie = (signedIn.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
      const again = ((await (await send("sign-in/options", {})).json()) as { options: Options }).options;
      await step(
        { says: session, writes: ["+sessions", "-challenges", "-sessions", "~passkeys"] },
        route("sign-in/verify"),
        route("sign-in/verify"),
        { credential: await device.signIn(again, { origin: ORIGIN, rpId: "constellation.test" }) },
        anyone,
      );
      const admin = { on, as: { cookie } };
      expect(await step(ok("setup"), route("status"), route("status"), undefined, anyone)).toEqual({ setup: false });
      await step(
        { ...ok("url"), writes: ["+events", "+people", "+sign_in_links", "-sign_in_links"] },
        route("links"),
        route("links"),
        { email: NOBODY },
        admin,
      );
      await step(
        overview("+events", "-passkeys", "-recovery_links", "-sessions", "-sign_in_links", "~people"),
        route("revoke"),
        `${route("revoke")}?answer=overview`,
        { email: NOBODY },
        admin,
      );
      await step(OLD_PAGE, route("revoke"), route("revoke"), { email: NOBODY }, admin);
      await step(
        { says: session.replace("=TOKEN;", "=;").replace("Max-Age=2592000", "Max-Age=0"), writes: ["-sessions"] },
        route("sign-out"),
        route("sign-out"),
        {},
        admin,
      );
      await step(SIGN_IN, "/api/overview", "/api/overview", undefined, admin);
      const onlyPost = `405 "Method not allowed" <allow: POST; ${JSON_HEADERS}>`;
      await step({ says: onlyPost }, route("links"), route("links"), undefined, admin);
      check();
    });
  });
}
