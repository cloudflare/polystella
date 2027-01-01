import { Ajv2020 } from "ajv/dist/2020.js";
import { beforeEach, describe, expect, it } from "vitest";

import { sqlite } from "../src/node/index.js";
import { createConstellation, memorySnapshots, passkeys } from "../src/server/index.js";
import { parseEntity } from "../src/server/parse.js";
import workspace from "../workspace-openapi.json" with { type: "json" };
import { ADMIN, type Harness, harness } from "./scenarios/route-harness.js";

// The document only describes what people send, and parse.ts checks it. These send the same bodies to both. Every body the app
// takes has to fit the document, apart from what it leaves unread. Where the app is stricter, the case is listed by name, so a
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
    ["a marker of a rule whose key is no id", changed("marker", { list: "rules", key: "two words" })],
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

  it("can have a wrong value where the app never reads one: a rule's marker has no ignoreCase", () => {
    const marker = changed("marker", { list: "rules", key: "tone", ignoreCase: "?!" });
    expect([takes(marker), fits(marker)]).toEqual([true, false]);
    expect(parseEntity(marker).value).toMatchObject({ ignoreCase: undefined });
  });
});

describe("a body that is sent", () => {
  let h: Harness;
  let app: ReturnType<Harness["app"]>;
  const headers = { "x-test-person": ADMIN, "content-type": "application/json" };
  let count = 0;

  beforeEach(async () => {
    h = harness({ createConstellation, passkeys, storage: () => ({ db: sqlite(), snapshots: memorySnapshots() }) });
    app = h.app({ formats: [{ id: "my-csv", label: "CSV", import: () => [] }] });
    await h.seed(app);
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

  interface Sends {
    /** The operation's path in the document. */
    path: keyof typeof workspace.paths;
    body: () => Promise<object>;
    /** The request the path is about, for those that close one. */
    id?: () => Promise<string>;
    stricter?: string[];
    unread?: string[];
  }
  const PUBLISHED = { kind: "dnt", value: { id: "d1", scope: { project: "shared", source: "all", locale: "global" }, term: "Bookshop" } };
  const movePins = [{ project: "bookshop", source: "default" }];
  /** The app leaves out what isn't a list, and reads each pin that is in one. */
  const MOVE_PINS = {
    stricter: ["movePins.0.project: text, empty, long", "movePins.0.source: text, empty, long"],
    unread: ["movePins: null, number, text, empty, object"],
  };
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
      return { path: sends.path.replace("{id}", id).replace("{project}", "bookshop"), body: await sends.body() };
    };
    /** Whether the app finds nothing wrong with the body itself, whatever else it says. */
    const send = async (path: string, body: unknown) => {
      const answer = await h.ask(app, { method: "POST", path, headers, body: JSON.stringify(body) });
      expect(answer.status, answer.text).toBeLessThan(500);
      return { stored: answer.status === 200, takes: answer.body.code !== "INVALID_REQUEST" && answer.body.code !== "REQUEST_TOO_LARGE" };
    };
    const whole = ["after", "base"];
    let ready = await prepare();
    const names = broken(ready.body, whole).map(([name]) => name);
    const [stricter, unread]: string[][] = [[], []];
    for (const [i, name] of names.entries()) {
      const [, body] = broken(ready.body, whole)[i] ?? [];
      const { takes: taken, stored } = await send(ready.path, body);
      if (!taken && fits(body)) stricter?.push(name);
      if (taken && !fits(body)) unread?.push(name);
      if (stored) ready = await prepare();
    }
    expect({ stricter: listed(stricter ?? []), unread: listed(unread ?? []) }).toEqual({
      stricter: sends.stricter ?? [],
      unread: sends.unread ?? [],
    });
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
      const to = path.replace("{id}", id).replace("{project}", "bookshop");
      const answer = await h.ask(app, { method: "POST", path: to, headers, body: JSON.stringify(example) });
      expect(answer.body.code, `${path}: ${answer.text.slice(0, 200)}`).not.toBe("INVALID_REQUEST");
      expect(answer.status, path).toBeLessThan(500);
    }
  });
});
