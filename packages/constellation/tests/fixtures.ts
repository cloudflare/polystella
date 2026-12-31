import {
  ALL_LOCALES,
  ALL_SOURCES,
  type ApprovalRequest,
  type Change,
  DEFAULT_SOURCE,
  type Entity,
  INFLECTION_SCOPE,
  type InflectionRules,
  entityRef,
  entityScope,
  type DntEntry,
  type ListKind,
  type Marker,
  type Rule,
  SHARED,
  applyChanges,
  toEntities,
  toWorkspace,
  type Scope,
  type Project,
  type Term,
  type Workspace,
} from "../src/index.js";
import { type RequestSummary, summarizeChanges } from "../src/requests.js";
import type { ConstellationOverview } from "../src/server/index.js";
import type { DraftsPreview } from "../src/server/preview.js";
import type { SqlDatabase } from "../src/server/sql.js";
import type { Draft } from "../src/server/store.js";

/**
 * Every published entry and draft: what the other ways of reading are compared with. Its own two queries, so it shares none
 * of the code it checks.
 */
export async function everything(db: SqlDatabase): Promise<{ workspace: Workspace; drafts: Draft[] }> {
  const [entries, drafts] = await Promise.all([
    db.all("SELECT entity FROM entities ORDER BY position, rowid"),
    db.all("SELECT ref, id, scope, before, after, by, at, version FROM drafts ORDER BY at, rowid"),
  ]);
  const parsed = <T>(value: unknown): T | null => (value === null ? null : (JSON.parse(String(value)) as T));
  return {
    workspace: toWorkspace(entries.map((r) => JSON.parse(String(r.entity)) as Entity)),
    drafts: drafts.map((r) => ({
      id: String(r.id),
      ref: String(r.ref),
      scope: parsed(r.scope) as Scope,
      before: parsed<Entity>(r.before),
      after: parsed<Entity>(r.after),
      by: String(r.by),
      at: String(r.at),
      version: String(r.version),
    })),
  };
}

/** What tests read of what `readingEverything` answers: an overview without its marks, holding every published entry and draft. */
export type EverythingAnswer = Omit<ConstellationOverview, "drafts" | "publish" | "layers" | "sourcesWithEntries"> & { drafts: Draft[] };

/** The same numbers on every run, so a failure can be run again. */
export function randomFrom(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
}

export const GLOBAL: Scope = { project: SHARED, source: ALL_SOURCES, locale: ALL_LOCALES };
export const SHARED_DE: Scope = { project: SHARED, source: ALL_SOURCES, locale: "de-DE" };
export const BLOG: Scope = { project: "blog", source: ALL_SOURCES, locale: ALL_LOCALES };
export const BLOG_DE: Scope = { project: "blog", source: ALL_SOURCES, locale: "de-DE" };
/** Any other layer, e.g. `at("blog", "de-DE", "mobile")` or `at("shared", "ja-JP")`. */
export const at = (project: string, locale: string, source: string = ALL_SOURCES): Scope => ({ project, source, locale });

export const rule = (id: string, ruleId: string, scope: Scope, instruction: string, extra: Partial<Rule> = {}): Rule => ({
  id,
  ruleId,
  scope,
  category: ruleId,
  instruction,
  send: "always",
  terms: [],
  pattern: "",
  ...extra,
});

export const dnt = (id: string, scope: Scope, term: string, extra: Partial<DntEntry> = {}): DntEntry => ({
  id,
  scope,
  term,
  ...extra,
});

/** An on or off marker. Preferred translation and Do not translate markers link by exact capitalisation unless `ignoreCase` is set. */
export const marker = (
  id: string,
  scope: Scope,
  list: ListKind,
  key: string,
  state: Marker["state"],
  extra: Partial<Marker> = {},
): Marker => ({
  id,
  scope,
  list,
  key,
  state,
  ...extra,
});

export const term = (id: string, scope: Scope, source: string, translation: string, extra: Partial<Term> = {}): Term => ({
  id,
  scope,
  source,
  translation,
  ...extra,
});

/** 32 real locales: more than the most target locales a translation request takes by default. */
export const WORLD_LOCALES = [
  "de-DE",
  "ja-JP",
  "fr-FR",
  "es-ES",
  "it-IT",
  "pt-PT",
  "pt-BR",
  "nl-NL",
  "sv-SE",
  "da-DK",
  "fi-FI",
  "pl-PL",
  "cs-CZ",
  "hu-HU",
  "el-GR",
  "ko-KR",
  "zh-CN",
  "ar-SA",
  "tr-TR",
  "ru-RU",
  "uk-UA",
  "ro-RO",
  "bg-BG",
  "hr-HR",
  "sk-SK",
  "lv-LV",
  "lt-LT",
  "et-EE",
  "sl-SI",
  "nb-NO",
  "he-IL",
  "th-TH",
];

export const project = (id: string, locales: string[], extra: Partial<Project> = {}): Project => ({
  id,
  name: id,
  locales,
  sourceLocale: "en",
  useShared: { rules: true, dnt: true, terms: true },
  sources: [{ id: DEFAULT_SOURCE, name: "Default" }],
  ...extra,
});

export const inflection = (language: string, extra: Partial<InflectionRules> = {}): InflectionRules => ({
  language,
  scope: INFLECTION_SCOPE,
  ...extra,
});

export const change = (before: Entity | null, after: Entity | null): Change => {
  const subject = after ?? before;
  if (!subject) throw new Error("change needs an entity");
  return { id: entityRef(subject), ref: entityRef(subject), scope: entityScope(subject), before, after, by: "inger", at: "" };
};

export const workspace = (extra: Partial<Workspace> = {}): Workspace => ({
  projects: { blog: project("blog", ["de-DE", "ja-JP"]), www: project("www", ["de-DE"]) },
  rules: [],
  dnt: [],
  terms: [],
  readmes: [],
  markers: [],
  inflections: [],
  ...extra,
});

/** `request` as the state lists it. */
export const summaryOf = ({ changes, ...request }: ApprovalRequest): RequestSummary => ({ ...request, ...summarizeChanges(changes) });

/**
 * What a window opened just now sends: a publish, request or discard that names `refs` gets their drafts as they are in
 * `state`, and a save's items get the text they replace. A ref without a draft gets a made-up version. Every other body stays as it is.
 */
export async function asSeenNow(body: unknown, state: () => Promise<Partial<EverythingAnswer>>): Promise<unknown> {
  if (typeof body !== "object" || body === null) return body;
  if ("items" in body && Array.isArray(body.items)) {
    const items = body.items as { ref?: string; after: Entity | null; base?: Entity | null }[];
    if (items.every((i) => i.base !== undefined)) return body;
    const { workspace: published, drafts = [] } = await state();
    const texts = new Map((published ? toEntities(applyChanges(published, drafts)) : []).map((e) => [entityRef(e), e]));
    return { ...body, items: items.map((i) => ({ base: texts.get(i.after ? entityRef(i.after) : (i.ref ?? "")) ?? null, ...i })) };
  }
  if (!("refs" in body) || !Array.isArray(body.refs)) return body;
  const { refs, ...rest } = body;
  const drafts = (await state()).drafts ?? [];
  return { ...rest, drafts: (refs as string[]).map((ref) => drafts.find((d) => d.ref === ref) ?? { ref, version: "no draft" }) };
}

type Fetches = { fetch(request: Request): Promise<Response> };
const AS_JSON = { url: "https://constellation.test", headers: { "content-type": "application/json" } };

/** The fingerprint a preview gives for publishing `drafts`. `like` is the request to sign in as. */
export async function fingerprintOf(app: Fetches, drafts: unknown, like: { url: string; headers: HeadersInit } = AS_JSON): Promise<string> {
  const init = { method: "POST", headers: like.headers, body: JSON.stringify({ drafts }) };
  const response = await app.fetch(new Request(new URL("/api/preview", like.url), init));
  return ((await response.json()) as Partial<DraftsPreview>).publish?.fingerprint ?? "nothing to publish";
}

/** `create`, whose apps preview each publish that has no fingerprint first and send the preview's, as the app does. */
export const previewing =
  <Options, App extends Fetches>(create: (options: Options) => App) =>
  (options: Options): App => {
    const app = create(options);
    return {
      ...app,
      async fetch(request: Request) {
        if (request.method !== "POST" || new URL(request.url).pathname !== "/api/publish") return app.fetch(request);
        const { url, headers } = request;
        const body = (await request.json()) as { drafts?: unknown; fingerprint?: unknown } | null;
        const sent = body && {
          ...body,
          fingerprint: body.fingerprint === undefined ? await fingerprintOf(app, body.drafts, request) : body.fingerprint,
        };
        return app.fetch(new Request(url, { method: "POST", headers, body: JSON.stringify(sent) }));
      },
    };
  };

/**
 * `create`, whose apps answer `GET /api/everything`, and a write that asks for nothing else, with the overview holding every published
 * entry and draft as `everything` reads them. What tests look at is there, whichever glossary it's in.
 */
export const readingEverything =
  <Options extends { db: SqlDatabase }, App extends Fetches>(create: (options: Options) => App) =>
  (options: Options): App => {
    const app = create(options);
    return {
      ...app,
      async fetch(request: Request) {
        const url = new URL(request.url);
        if (request.method === "GET" && url.pathname === "/api/everything") url.pathname = "/api/overview";
        else if (request.method === "POST" && /^\/api\/(?!v1\/)/.test(url.pathname) && !url.searchParams.has("answer"))
          url.searchParams.set("answer", "overview");
        else return app.fetch(request);
        const response = await app.fetch(new Request(url, request));
        if (!response.ok) return response;
        const body = (await response.clone().json()) as object;
        // Only the overview says who asked. A write with an answer of its own stays as it is.
        if (!("me" in body)) return response;
        return new Response(JSON.stringify({ ...body, ...(await everything(options.db)) }), response);
      },
    };
  };

/** Whether a content source has entries of its own. */
export const hasEntries = (ws: Workspace, project: string, source: string): boolean =>
  toEntities(ws)
    .map(entityScope)
    .some((scope) => scope.project === project && scope.source === source);
