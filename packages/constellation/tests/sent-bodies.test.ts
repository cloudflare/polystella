import { Ajv2020 } from "ajv/dist/2020.js";
import { beforeEach, describe, expect, it } from "vitest";

import { sqlite } from "../src/node/index.js";
import { createConstellation, memorySnapshots, passkeys } from "../src/server/index.js";
import { parseEntity } from "../src/server/parse.js";
import workspace from "../workspace-openapi.json" with { type: "json" };
import { sha256 } from "../src/sha256.js";
import { Authenticator, type Options } from "./scenarios/authenticator.js";
import { ADMIN, type Harness, ORIGIN, harness } from "./scenarios/route-harness.js";

// The document only describes what people send, and parse.ts checks it. These send the same bodies to both. Every body the app
// takes has to fit the document. Where the app is stricter, the case is listed by name, so a
// new difference fails.

type Body = Record<string, unknown>;
type Path = (string | number)[];

const schemas = workspace.components.schemas as Record<string, object>;
const ajv = new Ajv2020({ strict: false });
/** Whether the document lets `value` through. Like every reader, it accepts a code it doesn't know. */
const fitting = (schema: object) => {
  const validate = ajv.compile({ ...schema, components: { schemas } });
  return (value: unknown): boolean => validate(value);
};

const LONG = "x".repeat(100_001);
/** What is put in the place of a field, by the name the lists below use. */
const WRONG: Record<string, (value: unknown) => unknown> = {
  missing: () => undefined,
  null: () => null,
  number: () => 1.5,
  text: () => "?!",
  empty: () => "",
  list: () => [],
  object: () => ({}),
  long: (value) => (typeof value === "string" ? LONG : undefined),
  many: (value) => (Array.isArray(value) && value.length > 0 ? Array.from({ length: 5001 }, () => value[0] as unknown) : undefined),
};

const isObject = (value: unknown): value is Body => typeof value === "object" && value !== null && !Array.isArray(value);

/** Every field in `value`, down to those in `whole`, and only the first item of a list. */
function fieldsOf(value: unknown, whole: string[] = [], at: Path = []): Path[] {
  const inside = isObject(value) ? Object.keys(value) : Array.isArray(value) && value.length > 0 ? [0] : [];
  return inside.flatMap((key) => {
    const path = [...at, key];
    return [path, ...(whole.includes(String(key)) ? [] : fieldsOf((value as Body)[key], whole, path))];
  });
}

const valueAt = (value: unknown, path: Path): unknown => path.reduce<unknown>((inner, key) => (inner as Body)[key], value);

function withValue(body: unknown, path: Path, value: unknown): unknown {
  const copy = structuredClone(body);
  const last = path.at(-1) as string;
  const parent = valueAt(copy, path.slice(0, -1)) as Body;
  if (value === undefined && !Array.isArray(parent)) delete parent[last];
  else parent[last] = value;
  return copy;
}

/** `body` with each of its fields wrong in every way, each with its name, such as "drafts.0.ref long". */
function broken(body: object, whole?: string[]): [name: string, body: unknown][] {
  return fieldsOf(body, whole).flatMap((path) =>
    Object.entries(WRONG).flatMap(([kind, wrong]): [string, unknown][] => {
      const was = valueAt(body, path);
      const value = wrong(was);
      if (value === undefined && (kind !== "missing" || typeof path.at(-1) === "number")) return [];
      if (JSON.stringify(value) === JSON.stringify(was)) return [];
      return [[`${path.join(".")} ${kind}`, withValue(body, path, value)]];
    }),
  );
}

/** Names of bodies, with those of one field together: "ref long, empty". */
const listed = (names: string[]): string[] => {
  const byField = Map.groupBy(names, (name) => name.slice(0, name.lastIndexOf(" ")));
  return [...byField].map(([field, all]) => `${field}: ${all.map((name) => name.slice(field.length + 1)).join(", ")}`);
};

const LAYER = { project: "bookshop", source: "all", locale: "pt-PT" };
const ENTITIES: Record<string, Body> = {
  rule: {
    ...{ id: "r1", ruleId: "tone", scope: LAYER, category: "Tone", instruction: "Be brief.", send: "contains" },
    ...{ terms: ["cart"], pattern: "a+" },
  },
  dnt: { id: "d9", scope: LAYER, term: "Gift", ignoreCase: true, inflections: false, warnOnly: true },
  term: {
    ...{ id: "t9", scope: LAYER, source: "cart", translation: "cesto", otherTranslations: ["carrinho"], warning: "Ask first" },
    ...{ ignoreCase: true, inflections: false, warnOnly: true },
  },
  readme: { scope: LAYER, body: "Read me." },
  marker: { id: "m9", scope: LAYER, list: "dnt", key: "Gift", ignoreCase: true, state: "off" },
  project: {
    ...{ id: "shop", name: "Shop", locales: ["pt-PT"], sourceLocale: "en-GB", useShared: { rules: true, dnt: true, terms: true } },
    sources: [
      { id: "default", name: "App", locales: ["pt-PT"], sourceLocale: "en-US", format: "json", fields: ["title"] },
      { id: "messages", name: "Messages", format: "catalog", messageSyntax: "icu" },
    ],
  },
  inflection: {
    language: "pt",
    scope: { project: "shared", source: "all", locale: "global" },
    suffixes: [["o", "os"]],
    words: [["pão", "pães"]],
  },
};

const takes = (value: unknown): boolean => {
  try {
    parseEntity(value);
    return true;
  } catch {
    return false;
  }
};

describe("an entry that is sent", () => {
  const fits = fitting({ $ref: "#/components/schemas/Entity" });

  const ID = "text, empty, long";
  const SCOPE = ["project", "source", "locale"].map((field) => `value.scope.${field}: ${ID}`);
  /** Where the app is stricter than the document. Every other wrong value is refused by both, and nothing else by one of them. */
  const STRICTER: Record<string, string[]> = {
    rule: [
      `value.id: ${ID}`,
      `value.ruleId: ${ID}`,
      ...SCOPE,
      "value.category: long",
      "value.instruction: long",
      `value.send: ${ID}`,
      // None, in a rule that is sent when the text contains one.
      "value.terms: list, many",
      "value.terms.0: long",
      "value.pattern: long",
    ],
    dnt: [`value.id: ${ID}`, ...SCOPE, "value.term: empty, long"],
    term: [
      `value.id: ${ID}`,
      ...SCOPE,
      "value.source: empty, long",
      "value.translation: empty, long",
      "value.otherTranslations: many",
      "value.otherTranslations.0: empty, long",
      "value.warning: long",
    ],
    readme: [...SCOPE, "value.body: long"],
    marker: [`value.id: ${ID}`, ...SCOPE, `value.list: ${ID}`, "value.key: empty, long", `value.state: ${ID}`],
    project: [
      `value.id: ${ID}`,
      "value.name: long",
      // None, or without the one a content source uses.
      "value.locales: list, many",
      `value.locales.0: ${ID}`,
      // Older projects have none, so only an answer can lack it.
      `value.sourceLocale: missing, ${ID}`,
      "value.sources: list, many",
      `value.sources.0.id: ${ID}`,
      "value.sources.0.name: empty, long",
      "value.sources.0.locales: list, many",
      `value.sources.0.locales.0: ${ID}`,
      `value.sources.0.sourceLocale: ${ID}`,
      // Without it, the fields beside it have no meaning.
      `value.sources.0.format: missing, ${ID}`,
      "value.sources.0.fields: many",
      "value.sources.0.fields.0: empty, long",
    ],
    inflection: [
      `value.language: ${ID}`,
      ...SCOPE,
      "value.suffixes: many",
      "value.suffixes.0.0: long",
      "value.words: many",
      "value.words.0: list, many",
      `value.words.0.0: ${ID}`,
    ],
  };

  it.each(Object.keys(ENTITIES))("is checked as the document says, or more strictly where listed: %s", (kind) => {
    const entity = { kind, value: ENTITIES[kind] };
    expect([takes(entity), fits(entity)]).toEqual([true, true]);
    const bodies = broken(entity);
    expect(listed(bodies.filter(([, body]) => !takes(body) && fits(body)).map(([name]) => name))).toEqual(STRICTER[kind]);
    expect(bodies.filter(([, body]) => takes(body) && !fits(body)).map(([name]) => name)).toEqual([]);
  });

  const changed = (kind: string, change: Body) => ({ kind, value: { ...ENTITIES[kind], ...change } });
  const GLOBAL = { project: "shared", source: "all", locale: "global" };
  const [app, messages] = ENTITIES.project?.sources as [Body, Body];

  it.each<[string, unknown]>([
    ["a rule that matches a broken pattern", changed("rule", { send: "matches", pattern: "(" })],
    ["a term for every locale", changed("term", { scope: { ...LAYER, locale: "global" } })],
    ["a marker in the lowest layer", changed("marker", { scope: GLOBAL })],
    ["a marker of a term for every locale", changed("marker", { list: "terms", scope: { ...LAYER, locale: "global" } })],
    ["a marker of a rule whose key is no id", changed("marker", { list: "rules", key: "two words", ignoreCase: undefined })],
    ["a shared layer of one content source", changed("dnt", { scope: { ...GLOBAL, source: "app" } })],
    ["a project with a reserved id", changed("project", { id: "shared" })],
    ["a content source with a reserved id", changed("project", { sources: [app, { ...messages, id: "all" }] })],
    ["two content sources with one id", changed("project", { sources: [app, { ...app }] })],
    ["a project without its default content source", changed("project", { sources: [messages] })],
    ["a content source with a locale the project lacks", changed("project", { sources: [{ ...app, locales: ["ja-JP"] }] })],
    ["fields of a format that has none", changed("project", { sources: [{ ...app, format: "text" }] })],
    ["a message syntax without a catalog", changed("project", { sources: [app, { ...messages, format: "json" }] })],
    ["inflection rules outside the shared layer", changed("inflection", { scope: LAYER })],
    ["inflection rules without any", { kind: "inflection", value: { language: "pt", scope: GLOBAL } }],
    [
      "a word in two groups",
      changed("inflection", {
        words: [
          ["um", "uns"],
          ["um", "uma"],
        ],
      }),
    ],
  ])("is refused by the app alone for a rule across fields: %s", (_name, entity) => {
    expect([takes(entity), fits(entity)]).toEqual([false, true]);
  });

  it("has no ignoreCase as the marker of a rule, for the app and for the document", () => {
    const marker = (ignoreCase?: unknown, list = "rules") => changed("marker", { list, key: "tone", ignoreCase });
    for (const value of [true, false, null, "?!"]) expect([takes(marker(value)), fits(marker(value))]).toEqual([false, false]);
    for (const sent of [marker(), marker(true, "dnt"), marker(true, "terms")]) expect([takes(sent), fits(sent)]).toEqual([true, true]);
  });
});

describe("a body that is sent", () => {
  let h: Harness;
  let app: ReturnType<Harness["app"]>;
  const headers = {
    ...{ "x-test-person": ADMIN, cookie: "__Host-constellation-session=inger" },
    "content-type": "application/json",
  };
  const must = (path: string, body: unknown) => h.must(app, path, body, headers);
  let count = 0;

  beforeEach(async () => {
    h = harness({ createConstellation, passkeys, storage: () => ({ db: sqlite(), snapshots: memorySnapshots() }) });
    const options = {
      formats: [{ id: "my-csv", label: "CSV", import: () => [] }],
      models: { available: [{ id: "alpha" }, { id: "example-model" }] },
      modelPrices: { workersAI: { binding: { models: async () => [] } } },
    };
    // The same storage behind both ways to sign in.
    const [withHeaders, withPasskeys] = [h.app(options), h.app({ ...options, identity: passkeys({ origin: ORIGIN }) })];
    app = {
      fetch: (request) => (new URL(request.url).pathname.startsWith("/api/auth/") ? withPasskeys : withHeaders).fetch(request),
    };
    await h.seed(app);
    await h.db.batch([
      {
        sql: "INSERT INTO sessions (hash, email, expires_at) VALUES (?, ?, '2999-01-01T00:00:00.000Z')",
        params: [await sha256("inger"), ADMIN],
      },
    ]);
  });

  const word = () => ({ kind: "dnt", value: { id: `n${++count}`, scope: LAYER, term: `n${count}` } });
  async function drafts(): Promise<Body[]> {
    const saved = await h.must(app, "/api/drafts", { items: [{ after: word(), base: null }] });
    return (saved.drafts as Body[]).map(({ ref, version }) => ({ ref, version }));
  }
  async function request(): Promise<string> {
    const note = `n${++count}`;
    const { requests } = await h.must(app, "/api/requests", { drafts: await drafts(), note });
    return String((requests as Body[]).find((r) => r.note === note)?.id);
  }

  const linkToken = async () => String((await must("/api/auth/links", { email: ADMIN })).url).split("#sign-in=")[1];
  async function registration(): Promise<{ device: Authenticator; body: object }> {
    const [device, token] = [await Authenticator.create(), await linkToken()];
    const { options } = (await must("/api/auth/register/options", { token })) as { options: Options };
    return { device, body: { credential: shortened(await device.register(options, ORIGIN)), token, name: "Inger" } };
  }
  /** Without the fields the app never looks at, and which the document leaves out. */
  const shortened = ({ id, response }: { id: string; response: object }) => ({ id, response });
  const GRANT = { project: "bookshop", source: "default", locale: "pt-PT" };
  const account = { name: "Build", grants: [{ ...GRANT, locale: "*", permissions: ["glossary:read"] }] };
  const WRONG_ID = "text, empty, long";
  const WRONG_GRANT = ["project", "source", "locale"].map((field) => `grants.0.${field}: ${WRONG_ID}`);
  const WRONG_ACCOUNT = ["name: empty", ...WRONG_GRANT, "grants.0.permissions: list, many", `grants.0.permissions.0: ${WRONG_ID}`];
  const WRONG_EMAIL = { stricter: ["email: text, empty"] };
  const madeAccount = async () => String((await must("/api/service-accounts", { ...account, name: `n${++count}` })).id);

  interface Sends {
    /** The operation's path in the document. */
    path: keyof typeof workspace.paths;
    body: () => Promise<object>;
    /** What the `{id}` in the path is. */
    id?: () => Promise<string>;
    /** Its challenge is used up by most refusals too. */
    once?: true;
    stricter?: string[];
  }
  const PUBLISHED = { kind: "dnt", value: { id: "d1", scope: { project: "shared", source: "all", locale: "global" }, term: "Bookshop" } };
  const movePins = [{ project: "bookshop", source: "default" }];
  const MOVE_PINS = { stricter: ["movePins.0.project: text, empty, long", "movePins.0.source: text, empty, long"] };
  const SENDS: Record<string, Sends> = {
    import: {
      path: "/api/import",
      body: async () => ({ format: "my-csv", scope: LAYER, content: "a" }),
      stricter: ["format", "scope.project", "scope.source", "scope.locale"].map((field) => `${field}: text, empty, long`),
    },
    "save drafts": {
      path: "/api/drafts",
      body: async () => ({
        items: [
          { after: word(), base: null },
          { ref: "dnt:d1", after: null, base: PUBLISHED },
        ],
      }),
    },
    "delete an entry": { path: "/api/drafts", body: async () => ({ items: [{ ref: "dnt:d1", after: null, base: PUBLISHED }] }) },
    discard: { path: "/api/drafts/discard", body: async () => ({ drafts: await drafts() }) },
    headlines: { path: "/api/drafts/headlines", body: async () => ({ refs: (await drafts()).map(({ ref }) => ref) }) },
    "preview drafts": { path: "/api/preview", body: async () => ({ drafts: await drafts() }) },
    "preview a request": {
      path: "/api/preview",
      body: async () => ({ request: await request() }),
      stricter: ["request: text, empty, long"],
    },
    "preview a project": {
      path: "/api/preview",
      body: async () => ({ project: { id: "bookshop", after: null } }),
      stricter: ["project.id: text, empty, long"],
    },
    publish: {
      path: "/api/publish",
      async body() {
        const { publish } = await h.must(app, "/api/preview", { drafts: await drafts() });
        return { drafts: (publish as Body).drafts, note: "", fingerprint: (publish as Body).fingerprint, movePins };
      },
      ...MOVE_PINS,
    },
    "ask for approval": { path: "/api/requests", body: async () => ({ drafts: await drafts(), note: "Please" }) },
    approve: {
      path: "/api/requests/{id}/approve",
      id: request,
      body: async () => ({ note: "", confirm: "a", movePins }),
      ...MOVE_PINS,
    },
    return: { path: "/api/requests/{id}/return", id: request, body: async () => ({ comment: "No" }) },
    withdraw: { path: "/api/requests/{id}/withdraw", id: request, body: async () => ({}) },
    pin: {
      path: "/api/projects/{project}/pin",
      body: async () => ({ source: "default", release: 1 }),
      stricter: ["source: text, empty, long"],
    },
    keep: {
      path: "/api/reviews/keep",
      async body() {
        await h.db.batch([{ sql: "INSERT OR REPLACE INTO reviews (ref, reason, at) VALUES ('dnt:d1', 'changed', 'now')" }]);
        return { flags: [{ ref: "dnt:d1", at: "now" }] };
      },
    },
    "a person": {
      path: "/api/people",
      body: async () => ({ email: "noor@example.com", name: "Noor", grants: [GRANT] }),
      stricter: ["email: text, empty", ...WRONG_GRANT],
    },
    "model settings": {
      path: "/api/model-settings",
      async body() {
        const { modelSettings } = await h.must(app, "/api/overview");
        return {
          scope: LAYER,
          settings: {
            ...{ chain: ["alpha"], allowed: ["alpha"], maxTokens: 1000, temperature: 0.5, timeoutMs: 60_000 },
            ...{ firstTokenTimeoutMs: 60_000, idleTimeoutMs: 60_000 },
          },
          revision: (modelSettings as Body[])[0]?.revision ?? 0,
        };
      },
      stricter: [
        ...["project", "source", "locale"].map((field) => `scope.${field}: ${WRONG_ID}`),
        "settings.chain: list, many",
        `settings.chain.0: ${WRONG_ID}`,
        "settings.allowed: list, many",
        `settings.allowed.0: ${WRONG_ID}`,
        // The numbers that have to be whole.
        ...["maxTokens", "timeoutMs", "firstTokenTimeoutMs", "idleTimeoutMs"].map((field) => `settings.${field}: number`),
      ],
    },
    "a model's price": {
      path: "/api/model-prices",
      body: async () => ({ model: "alpha", price: { inputPerMillion: ++count, outputPerMillion: 2, cachedInputPerMillion: 0.5 } }),
      stricter: ["model: text, empty"],
    },
    "price refresh": {
      path: "/api/model-prices/refresh",
      body: async () => (await h.db.batch([{ sql: "DELETE FROM model_price_refreshes" }]), {}),
    },
    "new service account": {
      path: "/api/service-accounts",
      body: async () => ({ ...account, key: { name: "CI", expiresAt: "2999-01-01" } }),
      stricter: [...WRONG_ACCOUNT, "key.name: empty", "key.expiresAt: text, empty"],
    },
    "changed service account": {
      path: "/api/service-accounts/{id}",
      id: madeAccount,
      body: async () => ({ ...account, disabled: true }),
      stricter: WRONG_ACCOUNT,
    },
    "new key": {
      path: "/api/service-accounts/{id}/keys",
      id: madeAccount,
      body: async () => ({ name: "CI", expiresAt: "2999-01-01" }),
      stricter: ["name: empty", "expiresAt: text, empty"],
    },
    "linked identity": {
      path: "/api/service-accounts/{id}/identities",
      id: madeAccount,
      body: async () => ({ name: "CI", expiresAt: "2999-01-01", subject: `n${++count}.access` }),
      stricter: ["name: empty", "expiresAt: text, empty", "subject: empty"],
    },
    "revoked key": {
      path: "/api/service-accounts/{id}/credentials/{credential}/revoke",
      async id() {
        const id = await madeAccount();
        return `${id}/credentials/${String((await must(`/api/service-accounts/${id}/keys`, { name: "CI" })).id)}`;
      },
      body: async () => ({}),
    },
    "first admin": {
      path: "/api/auth/register/options",
      body: async () => (await h.db.batch([{ sql: "DELETE FROM passkeys" }]), { email: ADMIN, name: "Inger" }),
      ...WRONG_EMAIL,
    },
    "a sign-in link's options": { path: "/api/auth/register/options", body: async () => ({ token: await linkToken() }) },
    "a recovery link's options": {
      path: "/api/auth/register/options",
      async body() {
        const params = [await sha256("lost"), ADMIN];
        const sql = "INSERT OR REPLACE INTO recovery_links (hash, email, expires_at) VALUES (?, ?, '2999-01-01T00:00:00.000Z')";
        await h.db.batch([{ sql, params }]);
        return { recovery: "lost" };
      },
    },
    "a new passkey": {
      path: "/api/auth/register/verify",
      once: true,
      body: async () => (await registration()).body,
      stricter: [
        `credential.id: ${WRONG_ID}`,
        "credential.response.clientDataJSON: text, empty",
        "credential.response.attestationObject: text, empty",
        "token: text, empty",
      ],
    },
    "a recovered passkey": {
      path: "/api/auth/register/verify",
      once: true,
      async body() {
        const start = (await SENDS["a recovery link's options"]?.body()) as { recovery: string };
        const { options } = (await must("/api/auth/register/options", start)) as { options: Options };
        // A recovery ends the sessions of whoever it is for, and this one is for the admin who asks for everything here.
        await h.db.batch([{ sql: "UPDATE recovery_links SET email = 'inger@example.com'" }]);
        return { credential: shortened(await (await Authenticator.create()).register(options, ORIGIN)), ...start };
      },
      stricter: [
        `credential.id: ${WRONG_ID}`,
        "credential.response.clientDataJSON: text, empty",
        "credential.response.attestationObject: text, empty",
        "recovery: text, empty",
      ],
    },
    "sign-in options": { path: "/api/auth/sign-in/options", body: async () => ({}) },
    "sign in": {
      path: "/api/auth/sign-in/verify",
      once: true,
      async body() {
        const { device, body } = await registration();
        await must("/api/auth/register/verify", body);
        const { options } = (await must("/api/auth/sign-in/options", {})) as { options: Options };
        return { credential: shortened(await device.signIn(options, { origin: ORIGIN })) };
      },
      stricter: ["clientDataJSON", "authenticatorData", "signature"].map((field) => `credential.response.${field}: text, empty`),
    },
    "sign-in link": { path: "/api/auth/links", body: async () => ({ email: "noor@example.com" }), ...WRONG_EMAIL },
    "removed access": { path: "/api/auth/revoke", body: async () => ({ email: "noor@example.com" }), ...WRONG_EMAIL },
    "sign out": { path: "/api/auth/sign-out", body: async () => ({}) },
  };
  const operationAt = (path: keyof typeof workspace.paths) =>
    (
      workspace.paths as unknown as Record<
        string,
        { post: { requestBody: { content: { "application/json": { schema: object; example: object } } } } }
      >
    )[path]?.post.requestBody.content["application/json"] as { schema: object; example: object };

  it.each(Object.entries(SENDS))("is checked as the document says, or as listed: %s", async (_name, sends) => {
    const fits = fitting(operationAt(sends.path).schema);
    const prepare = async () => {
      const id = (await sends.id?.()) ?? "";
      return {
        path: sends.path.replace("{id}", id).replace("/credentials/{credential}", "").replace("{project}", "bookshop"),
        body: await sends.body(),
      };
    };
    /** Whether the app finds nothing wrong with the body itself, whatever else it says. */
    const send = async (path: string, body: unknown) => {
      const answer = await h.ask(app, { method: "POST", path, headers, body: JSON.stringify(body) });
      expect(answer.status, answer.text).toBeLessThan(500);
      const refusing = ["INVALID_REQUEST", "REQUEST_TOO_LARGE", "PASSKEY_NOT_VERIFIED"];
      return { stored: answer.status === 200, takes: !refusing.includes(String(answer.body.code)) };
    };
    const whole = ["after", "base"];
    let ready = await prepare();
    const names = broken(ready.body, whole).map(([name]) => name);
    const [stricter, looser]: [string[], string[]] = [[], []];
    for (const [i, name] of names.entries()) {
      const [, body] = broken(ready.body, whole)[i] ?? [];
      const { takes: taken, stored } = await send(ready.path, body);
      if (!taken && fits(body)) stricter.push(name);
      if (taken && !fits(body)) looser.push(name);
      if (stored || sends.once) ready = await prepare();
    }
    expect({ stricter: listed(stricter), looser: listed(looser) }).toEqual({ stricter: sends.stricter ?? [], looser: [] });
    expect(fits(ready.body)).toBe(true);
    if (sends.path !== "/api/requests/{id}/approve") expect((await send(ready.path, ready.body)).stored).toBe(true);
  });

  it("is one thing to preview, which only the app says", async () => {
    const fits = fitting(operationAt("/api/preview").schema);
    const both = { drafts: await drafts(), request: "x" };
    const answer = await h.ask(app, { method: "POST", path: "/api/preview", headers, body: JSON.stringify(both) });
    expect([answer.body.code, fits(both)]).toEqual(["INVALID_REQUEST", true]);
  });

  it("covers every request that takes a body, and each one's example passes both", async () => {
    const posts = Object.entries(workspace.paths).flatMap(([path, methods]) =>
      "post" in methods ? [path as keyof typeof workspace.paths] : [],
    );
    expect([...new Set(Object.values(SENDS).map(({ path }) => path))].sort()).toEqual([...posts].sort());
    for (const path of posts) {
      const { schema, example } = operationAt(path);
      expect(fitting(schema)(example), path).toBe(true);
      // The story of the examples isn't in this app, so it may refuse what they name, but never how they are written.
      const id = path.includes("{id}") ? await request() : "";
      const to = path.replace("{id}", id).replace("{project}", "bookshop").replace("{credential}", "x");
      const answer = await h.ask(app, { method: "POST", path: to, headers, body: JSON.stringify(example) });
      expect(answer.body.code, `${path}: ${answer.text.slice(0, 200)}`).not.toBe("INVALID_REQUEST");
      expect(answer.status, path).toBeLessThan(500);
    }
  });
});
