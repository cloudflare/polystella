import type { ModelPrice } from "@cloudflare/polystella-core";

import type { Capacity } from "../capacity/capacity.js";
import {
  type ApprovalRequest,
  type Change,
  type Entity,
  applyChanges,
  changeScopes,
  entityRef,
  entityScope,
  findConflicts,
  recordChange,
  toEntities,
} from "../changes.js";
import { type ReviewFlag, raisedReviews } from "../reviews.js";
import { type GlossaryFormat, builtInFormats } from "../formats.js";
import {
  ALL_LOCALES,
  ALL_SOURCES,
  type AccountGrant,
  type ActivityEvent,
  type Credential,
  type Marker,
  type Person,
  type Project,
  type PublishGrant,
  type RetiredSource,
  SERVICE_ACCOUNT_PREFIX,
  SHARED,
  type Scope,
  type ServiceAccount,
  type SourceDelivery,
  type Workspace,
  accountCan,
  canDeliver,
  canPublish,
  credentialActive,
  isDeletedProject,
  layersFor,
  sameScope,
  scopeKey,
  serviceAccountLabel,
  serviceAccountRef,
  sourceLocales,
} from "../model.js";
import { draftKey, modelSettingsKey, rebaseOnto, removalLabel, removedScopes } from "../deletions.js";
import {
  type DeploymentModels,
  type LayerModelSettings,
  type ModelCatalog,
  checkModelSettingsEdit,
  describeBreak,
  layerName,
  liveLayer,
  modelCatalog,
  modelLabel,
  modelSettingsSummary,
  shownBreaks,
} from "../models.js";
import type { Marks } from "../marks.js";
import { sameEntry } from "../merge.js";
import { type Release, buildBundle, buildDefaultLocales, defaultLocalesKey, nextReleases, releaseLabel, sourceLabel } from "../releases.js";
import { REQUEST_CLOSED, type RequestSummary, summarizeChanges } from "../requests.js";
import { type TranslationLimits, callTimes, translationLimits } from "../translation/limits.js";
import type { TranslationResult } from "../translation/outcomes.js";
import { TranslationRequestError, type TranslationRequestErrorCode } from "../translation/request.js";
import { type Wait, setUp } from "../translation/setup.js";
import {
  type TranslationServices,
  type TranslatorFactory,
  makeTranslator,
  translateContent,
  translatorLimits,
} from "../translation/translate.js";
import { type DatabaseSize, NO_ROOM_LEFT, databaseSize, isOutOfRoom } from "./database-size.js";
import { HEADLINES_AT_ONCE } from "../labels.js";
import { draftList, fullDraft, headlines, openedRequest } from "./drafts.js";
import { json, jsonText, newToken, readJson, sha256 } from "./http.js";
import {
  HttpError,
  ID,
  REF,
  accountGrant,
  credentialFields,
  id,
  layerKeys,
  textQuery,
  locale,
  machineSubject,
  modelPrice,
  modelSettings,
  object,
  parseEntity,
  publishGrant,
  scope,
  string,
} from "./parse.js";
import { openapiDocument } from "./openapi.js";
import { type PasskeySignIn, authRoutes, sessionIdentity } from "./passkeys.js";
import { type ModelPriceSources, type ModelPrices, type PriceOrigin, SCREEN, modelPrices } from "./prices.js";
import { OPERATIONS } from "./operations/index.js";
import {
  type Arrived,
  type AskedByAccount,
  type AskedByPerson,
  type MachineCaller,
  type Route,
  type Services,
  defineRoute,
} from "./operations/operation.js";
import { atOnePublish, layerGlossary, marksOf, overviewEntries, sourcesWithEntries, textGlossary } from "./overview.js";
import { digestOfParts, loadChanged, projectParts, releasePart } from "./project-parts.js";
import { type PreviewContext, previewDrafts, previewProject, previewRequest, publishFingerprint } from "./preview.js";
import { type RemovalImpact, impactIn, loadRemovalState, removalStatements } from "./removal.js";
import { type RequestContext, type RequestLog, errorDetail } from "./request-log.js";
import { routeRequests } from "./routing.js";
import type { Identity, SnapshotStore } from "./ports.js";
import { REVOKED, SETTLED, type SqlDatabase, type SqlStatement, TOO_MANY_REQUESTS, migrate } from "./sql.js";
import {
  DRAFTS_CHANGED,
  type Draft,
  MAX_DRAFT_BYTES,
  NO_DRAFT_ROOM,
  type PlacedDraft,
  type SeenDraft,
  type StoredRelease,
  clearReview,
  deleteModelPrice,
  draftsAsRead,
  deleteModelSettings,
  draftBytes,
  insertCredential,
  insertEvent,
  insertModelSettingChange,
  insertPublish,
  insertRelease,
  insertServiceAccount,
  lastModelSettingChange,
  lastPublish,
  loadCaller,
  loadCredentials,
  loadDraftRows,
  loadDraftsOf,
  loadEntries,
  loadEntriesOf,
  loadEvents,
  loadModelSettings,
  loadPeople,
  loadPerson,
  loadProject,
  loadProjects,
  loadRelated,
  loadReleases,
  loadRequest,
  loadRequests,
  loadRetiredSources,
  loadReviews,
  loadServiceAccount,
  loadServiceAccounts,
  loadServedRelease,
  loadSourceDelivery,
  loadView,
  noPublishSince,
  publishEntities,
  raiseReview,
  retireSource,
  revokeCredential,
  saveDraft,
  saveModelPrices,
  saveModelSettings,
  savePerson,
  saveRequest,
  takeDrafts,
  toPlacedDraft,
  touchCredential,
  updateServiceAccount,
  workspaceOf,
  writeDrafts,
} from "./store.js";

/** What `POST /api/drafts` answers for the entries it was sent, or for those in conflict: each has its draft in one, or is in the other. */
export interface EntriesNow {
  drafts: Draft[];
  /** Entries without a draft, with what's published, or null when nothing is. */
  gone: { ref: string; published: Entity | null }[];
}

type FoundEntries<D extends Change> = Omit<EntriesNow, "drafts"> & { drafts: D[] };

/** `EntriesNow` with what tells the app whether anyone changed something else in the same glossary. */
export interface EntriesAnswer extends EntriesNow, Marks {
  drafts: PlacedDraft[];
  /** Whether each content source the entries belong to, as project:source, still has entries of its own. */
  sourcesWithEntries: Record<string, boolean>;
}

export interface ConstellationOptions {
  db: SqlDatabase;
  snapshots: SnapshotStore;
  /** Who sent a request: an external sign-in such as `access()`, or `passkeys()` for Constellation's own sign-in. */
  identity: Identity | PasskeySignIn;
  /** Emails that can publish everywhere and manage people and service accounts. */
  admins: string[];
  /** Export and import formats. Defaults to the built-ins. */
  formats?: GlossaryFormat[] | undefined;
  /** The models people may choose for translation, and the limits no setting or request can pass. Unset turns model settings off. */
  models?: DeploymentModels | undefined;
  /** Where to read list prices, once a day, for `models` without a `price` of their own. Unset, only that one or one set on the Models screen counts. */
  modelPrices?: ModelPriceSources | undefined;
  /** Makes the translator for one of `models`. It turns on `POST /api/v1/translate`; unset, only glossaries are served. */
  translator?: TranslatorFactory | undefined;
  /** What one translation request may hold and how long it may take. Each limit left out keeps its default. */
  translationLimits?: Partial<TranslationLimits> | undefined;
  /**
   * Shares the AI's capacity with background work: a translation request then asks for a slot before each of its calls. `nodeCapacity`
   * on Node, `durableCapacity` with `waitUntil` on Workers. Unset, requests call without asking.
   */
  capacity?: Capacity | undefined;
  /** On Workers, `waitUntil` from `cloudflare:workers`: work the app starts then goes on after its answer. Node needs none. */
  waitUntil?: ((work: Promise<unknown>) => void) | undefined;
  /** The most bytes `db` can hold: D1's limit on your plan, or your own on Node. From 80% on, admins see a warning. Unset, nobody does. */
  maxDatabaseBytes?: number | undefined;
  /** Receives one record per request, which holds no content, and isn't awaited. Defaults to printing it as one JSON line. */
  log?: RequestLog | undefined;
}

/**
 * What GET /api/overview answers, and a write route with `?answer=overview`. `workspace` holds only the projects and inflection
 * rules, as published, and `drafts` only theirs. `GET /api/glossary` has the rest, one layer at a time.
 */
export interface ConstellationOverview extends Marks {
  me: Person & { admin: boolean };
  /** "passkeys" when Constellation signs people in itself, so the app shows invites and sign-out. */
  signIn: "passkeys" | "external";
  workspace: Workspace;
  /** `version` changes each time a draft is stored; publish, request and discard send it back. */
  drafts: PlacedDraft[];
  releases: Release[];
  /** `admin` people publish everywhere; their stored grants are ignored. */
  people: (Person & { admin: boolean })[];
  /** Machine callers and their grants. */
  serviceAccounts: ServiceAccount[];
  /** Every service account's keys and linked identities, revoked ones too; never a key or its hash. */
  credentials: Credential[];
  /** Pins and fetches per content source. A source with no row serves the latest release and has never been fetched. */
  sourceDelivery: SourceDelivery[];
  /** Deleted source ids, which their projects can't use again. */
  retiredSources: RetiredSource[];
  /** Published entries whose parent changed since they were published. */
  reviews: ReviewFlag[];
  /** Every pending request and the 200 newest, without their changes: `GET /api/requests/{id}` has a pending one's. */
  requests: RequestSummary[];
  events: ActivityEvent[];
  formats: { id: string; label: string; import: boolean; export: boolean }[];
  /** The deployment's models and limits; null when it configures none. */
  models: ModelCatalog | null;
  /** Where each price in `models` comes from, and whether there are sources to read again. */
  modelPrices: { from: PriceOrigin[]; refetchable: boolean };
  modelSettings: LayerModelSettings[];
  /** For admins only; null for everyone else, and when `db` can't tell its size. */
  database: DatabaseSize | null;
  /** The content sources with entries of their own, as project:source, with the drafts applied. */
  sourcesWithEntries: string[];
}

/** What a write answers beside the overview. */
type Extra = Record<string, unknown>;
const NOTHING_ELSE: Extra = {};
type Write = () => Promise<Response | Extra>;

export interface Constellation {
  /** Answers /api/*, /health and /ready; everything else is the host's (usually the UI's static files). */
  fetch(request: Request): Promise<Response>;
}

/** The HTTP status for each reason a translation request fails: 4xx when the caller has to change something. */
export const TRANSLATION_STATUS: Record<TranslationRequestErrorCode | NonNullable<TranslationResult["code"]>, number> = {
  INVALID_REQUEST: 400,
  UNKNOWN_OPTION: 400,
  SOURCE_LOCALE_REQUIRED: 400,
  SAME_LOCALE: 400,
  FORMAT_REQUIRED: 400,
  OPTION_NOT_ALLOWED: 400,
  INVALID_FIELDS: 400,
  FIELDS_REQUIRED: 400,
  INVALID_HINTS: 400,
  INVALID_CONTENT: 400,
  NOTHING_TO_TRANSLATE: 400,
  SOURCE_NOT_AVAILABLE: 403,
  TARGET_NOT_AVAILABLE: 403,
  MODEL_NOT_AVAILABLE: 403,
  REQUEST_TOO_LARGE: 413,
  SEGMENT_TOO_LARGE: 413,
  OUTPUT_TOO_LONG: 413,
  REQUEST_IN_PROGRESS: 409,
  IDEMPOTENCY_KEY_REUSED: 409,
  ANSWER_NOT_KEPT: 409,
  CANCELLED: 499,
  MODEL_SETTINGS_INVALID: 500,
  GLOSSARY_UNAVAILABLE: 500,
  // Not 502: Cloudflare can replace an origin's 502 or 504 body with its own error page, and the caller needs this one.
  // https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-5xx-errors/error-502-504
  TRANSLATION_FAILED: 500,
  DEADLINE_EXCEEDED: 504,
  TRANSLATION_OFF: 501,
  CAPACITY_UNAVAILABLE: 503,
};

const retryAfter = (seconds: number | undefined): Record<string, string> =>
  seconds === undefined ? {} : { "retry-after": String(seconds) };

/** Built by the first request for it. It is the same for every installation. */
let openapi: ReturnType<typeof openapiDocument> | undefined;

const EVERYWHERE: PublishGrant = { project: "*", source: "*", locale: "*" };

// A pin is one source's: a grant naming a deleted source or project covers nothing.
const canPin = (me: Person, { project, source }: { project: string; source: string }, retired: RetiredSource[]): boolean =>
  canDeliver(me.grants, project, source, retired);

const now = (): string => new Date().toISOString();

const OLD_PAGE = "This page is from before an update. Reload it, then try again.";

/** The drafts a publish, request or discard names, each with the version on the sender's screen. */
function seenDrafts(body: Record<string, unknown>): SeenDraft[] {
  // A tab from before versions sends only `refs`, which can't say what its user saw.
  if (!Array.isArray(body.drafts)) throw new HttpError(400, OLD_PAGE);
  const drafts: unknown[] = body.drafts;
  return drafts.map((value, i) => {
    const draft = object(value, `drafts[${i}]`);
    return { ref: string(draft.ref, `drafts[${i}].ref`, 300), version: string(draft.version, `drafts[${i}].version`, 100) };
  });
}

const noteOf = (body: Record<string, unknown>, field = "note"): string =>
  body[field] === undefined ? "" : string(body[field], field, 2000);

/** The preview digest someone confirmed: `previewDigest` of what they saw. */
const confirmOf = (body: Record<string, unknown>): string | undefined =>
  body.confirm === undefined ? undefined : string(body.confirm, "confirm", 100);

const pinKey = ({ project, source }: { project: string; source: string }): string => `${project}/${source}`;

/** Why a draft or request save failed when a publish landed between its reads and its write. */
const RACED_SAVE = "Someone published while this was being saved. Reload and try again.";
/** Why a save, withdrawal or approval gave up. */
const KEEPS_CHANGING = "Others keep changing this at the same moment. Try again in a minute.";
/** Why nothing was published, requested or discarded when a draft isn't the version someone saw. */
const UNSEEN_DRAFTS =
  "This didn't go through, because some of these drafts changed or are gone since you opened them. Check what they say now, then try again.";
/** A save that would replace text its sender never saw. `now` is what those entries say. */
class Conflict extends HttpError {
  constructor(readonly now: EntriesNow) {
    super(409, "Someone else changed this since you opened it. Nothing was saved.");
  }
}

const sameText = (a: Entity | null, b: Entity | null): boolean => JSON.stringify(a) === JSON.stringify(b);

/** A Worker opens at most six connections at once, and waiting for the uploads one project after another took 3 times as long. */
const UPLOADS_AT_ONCE = 6;

/** A write that failed because something it had read changed meanwhile. */
class Raced extends HttpError {
  constructor(message: string) {
    super(409, message);
  }
}

/** Nothing was published, because someone else published after the preview. The code tells it from drafts that changed. */
class PublishedSince extends HttpError {
  constructor() {
    super(409, "Someone else published since you opened this. Check what it does now, then try again.", "PUBLISHED_SINCE");
  }
}

/** Runs `attempt`, which must read everything it writes over, again when that changed before its write. */
// shortcut: each lost approval leaves its unused bundle files in storage, delete them once that takes real space.
async function retryRaced<T>(attempt: () => Promise<T>): Promise<T> {
  for (let left = 2; ; left--) {
    try {
      return await attempt();
    } catch (error) {
      if (!(error instanceof Raced)) throw error;
      if (left === 0) throw new HttpError(409, KEEPS_CHANGING);
    }
  }
}

const NO_ROOM_TO_RETURN =
  "This request stays pending. The changes would go back to the drafts, and there is no room for them. Publish or discard drafts first.";

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

const priceSummary = ({ inputPerMillion, outputPerMillion, cachedInputPerMillion }: ModelPrice): string =>
  `$${inputPerMillion} in, ${cachedInputPerMillion === undefined ? "" : `$${cachedInputPerMillion} cached in, `}$${outputPerMillion} out per million tokens`;

/** Why an entry can't live in `scope`, or null when its project and source exist in `ws` and use its locale. */
function missingScope(ws: Pick<Workspace, "projects">, scope: Scope): string | null {
  if (scope.project === SHARED) return null;
  const project = ws.projects[scope.project];
  if (!project) return `There's no project ${scope.project}`;
  const source = project.sources.find((s) => s.id === scope.source);
  if (scope.source !== ALL_SOURCES && !source) return `${project.name} has no source ${scope.source}`;
  // So a removed locale starts empty when it's added back.
  const used = source ? sourceLocales(project, source.id) : project.locales;
  if (scope.locale !== ALL_LOCALES && !used.includes(scope.locale)) {
    return `${source ? `${project.name} · ${source.name}` : project.name} doesn't use ${scope.locale}`;
  }
  return null;
}

// Two markers for one entry in one layer would leave its state up to list order.
const duplicateMarker = (ws: Workspace, marker: Marker): boolean =>
  ws.markers.some((m) => m.id !== marker.id && m.list === marker.list && sameScope(m.scope, marker.scope) && sameEntry(m, marker));

/** Why a saved project reuses a deleted id: the whole project's, or one of its sources'. */
const reusedId = (project: Project, retired: RetiredSource[]): string | null => {
  if (isDeletedProject(project.id, retired)) return `The project id ${project.id} was deleted and can't be used again`;
  const reused = project.sources.find((s) => retired.some((r) => r.project === project.id && r.source === s.id));
  return reused ? `The source id ${reused.id} was deleted from ${project.name} and can't be used again` : null;
};

/** Sources a publish deletes from projects that still exist. */
const removedSources = (before: Workspace, after: Workspace): RetiredSource[] =>
  Object.values(after.projects).flatMap((project) =>
    (before.projects[project.id]?.sources ?? [])
      .filter((old) => !project.sources.some((s) => s.id === old.id))
      .map((old) => ({ project: project.id, source: old.id })),
  );

// One answer for every refused credential (missing, unknown, expired, revoked, unlinked or disabled), so none can tell which.
const NO_SERVICE_ACCOUNT = "Send a service account key as a Bearer token";
const KEY = /^cst_[A-Za-z0-9_-]{43}$/;
const LAST_USED_EVERY_MS = 60_000;

/** "cst_" makes a leaked key easy to spot; the rest is 32 random bytes. */
const newKey = (): string => `cst_${newToken()}`;

const isServiceAccount = (by: string): boolean => by.startsWith(SERVICE_ACCOUNT_PREFIX);

/** Whoever acts: a person, or a service account with the credential it used, which activity records next to it. */
type Actor = Person & { credential?: string | undefined };

/** A service account in the shape activity, requests and changes record callers in. */
const actorOf = ({ account, credential }: MachineCaller): Actor => ({
  email: serviceAccountRef(account.id),
  name: serviceAccountLabel(account),
  grants: [],
  credential: credential.id,
});

/** An entity to save, or a ref with `after: null` to delete. */
type DraftItem = { ref: string; after: Entity | null };

function itemsOf(body: Record<string, unknown>): DraftItem[] {
  const items = Array.isArray(body.items) ? body.items : [];
  if (items.length === 0 || items.length > 5000) throw new HttpError(400, "Send between 1 and 5000 items");
  return items.map((value, i) => {
    const item = object(value, `items[${i}]`);
    const after = item.after === null ? null : parseEntity(item.after);
    return { ref: after ? entityRef(after) : string(item.ref, `items[${i}].ref`, 300), after };
  });
}

/** A save's items, each with the text its sender saw: `base`, null for an entry that wasn't there. */
function seenItemsOf(body: Record<string, unknown>): (DraftItem & { base: Entity | null })[] {
  const items = itemsOf(body);
  const sent = body.items as { base?: Entity | null }[];
  return items.map((item, i) => {
    const base = sent[i]?.base;
    // A tab from before the update doesn't say what its user saw.
    if (base === undefined) throw new HttpError(400, OLD_PAGE);
    // Only ever compared, so it needs no other check.
    return { ...item, base };
  });
}

function accountFields(body: Record<string, unknown>): { name: string; grants: AccountGrant[] } {
  if (!Array.isArray(body.grants)) throw new HttpError(400, "grants must be a list");
  const grants: unknown[] = body.grants;
  const name = string(body.name, "name", 200).trim();
  if (name === "") throw new HttpError(400, "name can't be empty");
  return { name, grants: grants.map((g, i) => accountGrant(g, `grants[${i}]`)) };
}

export function createConstellation(options: ConstellationOptions): Constellation {
  const { db, snapshots } = options;
  const passkeys = typeof options.identity === "function" ? null : options.identity;
  const identity = typeof options.identity === "function" ? options.identity : sessionIdentity(db, options.identity);
  const formats = options.formats ?? builtInFormats;
  const admins = new Set(options.admins.filter((email) => email.trim() !== "").map((email) => email.toLowerCase()));
  const isAdmin = (email: string): boolean => admins.has(email);
  const catalog = options.models === undefined ? null : modelCatalog(options.models);
  if (options.translator && !catalog)
    throw new Error("[constellation] translator needs models, which lists the models it may be asked for");
  const requestLimits = translationLimits(options.translationLimits);
  const size = databaseSize(db, options.maxDatabaseBytes);
  if (options.modelPrices && !catalog) throw new Error("[constellation] modelPrices needs models, which lists the models to price");
  if (options.waitUntil !== undefined && typeof options.waitUntil !== "function")
    throw new Error("[constellation] waitUntil must be a function");
  /** Lets `work`, which never rejects, go on after the answer or once the caller has left. */
  const keepRunning = (work: Promise<unknown>): void => {
    try {
      options.waitUntil?.(work);
    } catch (error) {
      console.error(`waitUntil failed: ${errorDetail(error)}`);
    }
  };
  const prices = catalog ? modelPrices(db, catalog, options.modelPrices ?? {}, keepRunning) : undefined;
  let migration: Promise<void> | undefined;
  /** The next request starts another migration, unless a newer one than `old` already runs. */
  const forgetMigration = (old: Promise<void> | undefined): void => {
    if (migration === old) migration = undefined;
  };
  const migrated = (): Promise<void> => {
    if (migration) return migration;
    const started = migrate(db);
    started.catch(() => forgetMigration(started));
    return (migration = started);
  };
  /**
   * `migrated`, for as long as `wait` lets it. One it gave up on is forgotten, or it could hold up every later request. Two at once
   * are safe.
   */
  async function migratedWithin(wait: Wait): Promise<void> {
    let current: Promise<void> | undefined;
    try {
      await wait(() => (current = migrated()));
    } catch (error) {
      forgetMigration(current);
      // Other requests may still wait for it, and on Workers it would stop with the request that started it.
      if (current) keepRunning(current.catch(() => undefined));
      throw error;
    }
  }

  const makeTranslators = (): void => {
    const { translator } = options;
    if (!translator || !catalog) return;
    const limits = translatorLimits({ catalog, limits: options.models?.limits ?? {} });
    for (const { id } of catalog.available) makeTranslator(translator, id, limits);
  };

  /** Waits for a write that only records a visit or a use. Without room for it, the request goes on and its log record has the error. */
  async function recorded(context: RequestContext, write: Promise<unknown>): Promise<void> {
    try {
      await write;
    } catch (error) {
      if (!isOutOfRoom(error)) throw error;
      context.error = errorDetail(error);
    }
  }

  async function signedIn(request: Request, context: RequestContext): Promise<Person> {
    const user = await identity(request);
    // A machine acts only as its service account, on the machine paths. A person named like a service account could
    // withdraw its requests and sign its activity.
    if (!user || !("email" in user) || user.email.trim() === "" || isServiceAccount(user.email.toLowerCase()))
      throw new HttpError(401, "Sign in to use Constellation");
    const email = user.email.toLowerCase();
    let person = await loadPerson(db, email);
    if (!person) {
      // Recorded on first visit, so admins can find people to grant and the feed can show their names.
      person = { email, name: user.name ?? email, grants: [] };
      // DO NOTHING: an admin may have saved this person's grants a moment ago.
      await recorded(
        context,
        db.batch([
          {
            sql: "INSERT INTO people (email, name, grants) VALUES (?, ?, '[]') ON CONFLICT(email) DO NOTHING",
            params: [email, person.name],
          },
        ]),
      );
    }
    return admins.has(email) ? { ...person, grants: [EVERYWHERE] } : person;
  }

  async function nameOf(by: string): Promise<string> {
    if (!isServiceAccount(by)) return (await loadPerson(db, by))?.name ?? by;
    const account = await loadServiceAccount(db, { id: by.slice(SERVICE_ACCOUNT_PREFIX.length) });
    return account ? serviceAccountLabel(account) : by;
  }

  /** Names of the requests' authors, one lookup per author however many requests a removal touches. */
  const authorsOf = async (requests: RequestSummary[]): Promise<Map<string, string>> =>
    new Map(await Promise.all([...new Set(requests.map((r) => r.by))].map(async (by) => [by, await nameOf(by)] as const)));

  const event = (me: Actor, type: ActivityEvent["type"], title: string, detail = "", requestId: string | null = null): SqlStatement =>
    insertEvent({ id: crypto.randomUUID(), at: now(), by: me.email, type, title, detail, requestId, credential: me.credential ?? null });

  async function overview(me: Person): Promise<ConstellationOverview> {
    // Never an error for people publishing all the time: this also answers writes that went through.
    const { publish, value } = await atOnePublish(db, async (): Promise<Omit<ConstellationOverview, "publish">> => {
      const [
        entries,
        releases,
        people,
        serviceAccounts,
        credentials,
        sourceDelivery,
        retiredSources,
        reviews,
        requests,
        events,
        modelSettingRows,
        priced,
      ] = await Promise.all([
        overviewEntries(db),
        loadReleases(db),
        loadPeople(db),
        loadServiceAccounts(db),
        loadCredentials(db),
        loadSourceDelivery(db),
        loadRetiredSources(db),
        loadReviews(db),
        loadRequests(db),
        loadEvents(db),
        loadModelSettings(db),
        prices?.priced(),
      ]);
      return {
        me: { ...me, admin: admins.has(me.email) },
        signIn: passkeys ? "passkeys" : "external",
        ...entries,
        releases: releases.map(({ snapshot: _snapshot, ...release }) => release),
        people: people.map((p) => ({ ...p, admin: admins.has(p.email) })),
        serviceAccounts,
        credentials,
        sourceDelivery,
        retiredSources,
        reviews,
        requests,
        events,
        formats: formats.map((f) => ({ id: f.id, label: f.label, import: f.import !== undefined, export: f.export !== undefined })),
        models: priced?.catalog ?? null,
        modelPrices: { from: priced?.from ?? [], refetchable: prices?.refetchable ?? false },
        modelSettings: modelSettingRows,
        database: admins.has(me.email) ? size.read() : null,
      };
    });
    return { ...value, publish };
  }

  /** Runs a write batch, turning the database's race guards into 409s. */
  async function commit(
    statements: SqlStatement[],
    raced = "Something changed while this was being published. Reload and try again.",
    noRoom = "There is no room for this in the drafts. Publish or discard drafts first, or save less at once.",
  ): Promise<void> {
    try {
      await db.batch(statements);
    } catch (error) {
      const message = String(error);
      if (message.includes(SETTLED)) throw new HttpError(409, REQUEST_CLOSED);
      if (message.includes(REVOKED)) throw new HttpError(409, "This is already revoked");
      if (message.includes(TOO_MANY_REQUESTS)) {
        throw new HttpError(429, "This service account has 20 requests that are pending or less than an hour old. Try again later.");
      }
      if (message.includes(NO_DRAFT_ROOM)) {
        const mb = (bytes: number) => `${Number((bytes / 1_000_000).toFixed(1))} MB`;
        const taken = mb(await draftBytes(db));
        throw new HttpError(413, `${noRoom} All drafts together can take ${mb(MAX_DRAFT_BYTES)}, and take ${taken} now.`);
      }
      if (message.includes(DRAFTS_CHANGED)) throw new Raced(UNSEEN_DRAFTS);
      if (message.includes("UNIQUE")) throw new Raced(raced);
      throw error;
    }
  }

  const assertCanPublish = (me: Person, changes: Change[], retired: RetiredSource[]): void =>
    assertCovers(me, changes.flatMap(changeScopes), retired);

  function assertCovers(me: Person, scopes: Scope[], retired: RetiredSource[]): void {
    const uncovered = scopes.filter((s) => !canPublish(me.grants, s, retired));
    const denied = [...new Set(uncovered.map(scopeKey))];
    if (denied.length > 0) throw new HttpError(403, `You can't publish to ${denied.join(", ")}. Request approval instead.`);
  }

  /**
   * What publishing `changes` removes, or null. `published` needs only the changed entries and their projects. It loads
   * drafts, requests and grants for a removal alone.
   */
  async function impactOf(published: Workspace, changes: Change[], approving?: string): Promise<RemovalImpact | null> {
    const removed = removedScopes(published, applyChanges(published, changes));
    if (removed.length === 0) return null;
    return impactIn(published, await loadRemovalState(db, removed, isAdmin), changes, approving);
  }

  async function blockedBy(requests: RequestSummary[]): Promise<string> {
    const authors = await authorsOf(requests);
    const named = requests.map(
      (r) => `${authors.get(r.by) ?? r.by}'s request${r.note ? ` “${r.note}”` : ""} from ${r.at.slice(0, 10)} (${r.id})`,
    );
    const one = requests.length === 1;
    return `This would remove part of ${named.join(", ")}, which also ${one ? "changes" : "change"} things outside what's removed. Withdraw ${one ? "it" : "them"}, or ask for changes, first.`;
  }

  /**
   * Writes `changes`, cuts one release per affected content source and stores their bundles, all or nothing.
   * Removing a project, source or locale also deletes its entries and drafts and closes the requests inside it in the
   * same write ([`deletionImpact`](../deletions.ts)); a deleted source's id is retired.
   * `check` is what the person saw. A publish has the fingerprint of its preview. An approval has the digest the request was
   * made with (`requested`), or the newer one the approver `confirmed`.
   */
  async function publish(
    me: Person,
    changes: Change[],
    note: string,
    movePins: Set<string>,
    extra: (titles: string) => SqlStatement[],
    check: { fingerprint: string; drafts: SeenDraft[] } | { requestId: string; requested: string; confirmed: string | undefined },
  ) {
    // Read before everything else, so any publish that lands between two reads takes this number first and this one fails.
    const sequence = await lastPublish(db);
    // One without a number, or with a later one, isn't from a preview: the comparison below refuses it.
    if ("fingerprint" in check && Number(/^(\d+)\./.exec(check.fingerprint)?.[1]) < sequence) throw new PublishedSince();
    const [changed, retired] = await Promise.all([loadChanged(db, changes), loadRetiredSources(db)]);
    const published = workspaceOf(changed);
    assertCanPublish(me, changes, retired);
    const edited = applyChanges(published, changes);
    const publishedRefs = new Set(toEntities(published).map(entityRef));
    const problemWith = ({ ref, before, after }: Change): string | null => {
      if (after) return after.kind === "project" ? reusedId(after.value, retired) : missingScope(edited, after.value.scope);
      // Deleting a published entry is always fine, even one a deleted project left behind.
      // One already deleted with its source gets this clearer message rather than a conflict.
      if (before && before.kind !== "project" && !publishedRefs.has(ref)) return missingScope(published, before.value.scope);
      return null;
    };
    for (const change of changes) {
      const problem = problemWith(change);
      if (problem)
        throw new HttpError(409, `${problem}, so these changes can't be published. Discard them, or include the change that adds it.`);
    }
    if (findConflicts(published, changes).length > 0)
      throw new HttpError(409, "Someone published over some of these changes. Review them first.");
    // Drafts and requests are checked when made, but two requests (or a request and the draft) can each add one.
    if (changes.some((c) => c.after?.kind === "marker" && duplicateMarker(edited, c.after.value))) {
      throw new HttpError(409, "Another entry already turns that entry on or off in the same layer. Reset one of them first.");
    }
    const impact = await impactOf(published, changes, "requestId" in check ? check.requestId : undefined);
    if (impact) {
      // The removed entries, and the requests it closes: closing one is like sending it back, which needs grants for it too.
      assertCovers(me, impact.requires, retired);
      if (impact.blocks.length > 0) throw new HttpError(409, await blockedBy(impact.blocks));
    }
    const parts = await projectParts(db, changes, changed);
    // Compared with the state this publish writes over; a publish landing after this read fails on `sequence`.
    const asSeen =
      "fingerprint" in check
        ? (await publishFingerprint(sequence, check.drafts, impact)) === check.fingerprint
        : (await digestOfParts(parts, impact)) === (check.confirmed ?? check.requested);
    if (!asSeen)
      throw new HttpError(
        409,
        impact
          ? "What this removes changed since it was reviewed. Review the new preview and confirm again."
          : "fingerprint" in check
            ? "This isn't what the preview showed. Check the new preview, then try again."
            : "Inherited entries or inflection rules changed since this request was made, so it now publishes something else. Review the new preview and approve again.",
      );
    const removed = removedSources(published, edited);
    const at = now();
    const stored: StoredRelease[] = [];
    const names: string[] = [];
    // By ref, because a shared entry's flag comes up again with every project.
    const raised = new Map<string, ReviewFlag>();
    // Running uploads, and failed ones, which end the publish at the next file or after the last project.
    const uploads = new Set<Promise<void>>();
    let failed = false;
    const store = async (key: string, file: object): Promise<void> => {
      while (failed || uploads.size >= UPLOADS_AT_ONCE) await Promise.race(uploads);
      const upload = snapshots.put(key, JSON.stringify(file)).then(() => void uploads.delete(upload));
      uploads.add(upload);
      upload.catch(() => (failed = true));
    };
    for (const id of parts.projects) {
      const part = await parts.read(id);
      const { before } = part;
      const { after, plans } = releasePart(part, changes, impact?.removed ?? []);
      const earlier = (await Promise.all(plans.map((p) => loadReleases(db, p)))).flat();
      const created = nextReleases(earlier, plans, { note, by: me.email, at }).map((r): StoredRelease => ({
        ...r,
        // A fresh key per release: a publish that loses the race below can't overwrite the winner's snapshot, and
        // sources whose ids differ only in case can't share a file on a case-insensitive disk.
        snapshot: `bundles/${r.project}/${r.source}/${r.number}-${crypto.randomUUID()}.json`,
      }));
      for (const r of created) {
        await store(r.snapshot, buildBundle(after, [...earlier, ...created], r.project, r.source, r.number));
        await store(defaultLocalesKey(r.snapshot), buildDefaultLocales(after, r.project, r.source, r.number));
      }
      stored.push(...created);
      names.push(...created.map((r) => releaseLabel(after, r)));
      for (const flag of raisedReviews(before, after)) raised.set(flag.ref, { ...flag, at });
    }
    await Promise.all(uploads);
    const title = names.length > 0 ? names.join(", ") : plural(changes.length, "change");
    // A deleted project's pins and fetch records go with it, and its id is retired with all its sources so grants for it cover nothing.
    const deletedProjects = changes
      .filter((c) => c.after === null && c.before?.kind === "project")
      .map((c) => c.ref.slice("project:".length));
    const authors = await authorsOf(impact?.closes ?? []);
    const removal = impact && {
      removed: impact.removed,
      sequence: sequence + 1,
      // shortcut: one JSON parameter, so past about 15,000 drafts in the removed part it passes D1's 2 MB; batch it then.
      readDrafts: impact.drafts.map(draftKey),
      readRequests: impact.closes.map((r) => r.id),
      readModelSettings: impact.modelSettings.map(modelSettingsKey),
      closes: impact.closes.map((request) => ({
        request,
        event: {
          id: crypto.randomUUID(),
          at,
          by: me.email,
          type: "request" as const,
          title: `${me.name} closed ${authors.get(request.by) ?? request.by}'s request`,
          detail: `Everything it asked to change was inside ${impact.removed.map((r) => removalLabel(published, r)).join(", ")}, which this publish removed.`,
          requestId: request.id,
          credential: null,
        },
      })),
      by: me.email,
      at,
    };
    const written = commit([
      insertPublish(sequence + 1),
      // The removed scope's own entries are deleted by `removalStatements`, in one statement however many there are.
      ...publishEntities(changes, sequence + 1),
      // Publishing an edit or reset of a flagged entry settles its review; entries whose parent changed get one.
      ...changes.map((c) => clearReview(c.ref)),
      ...[...raised.values()].map(raiseReview),
      ...removed.map(retireSource),
      ...deletedProjects.flatMap((project) =>
        (published.projects[project]?.sources ?? []).map((s) => retireSource({ project, source: s.id })),
      ),
      ...stored.map(insertRelease),
      ...stored
        .filter((r) => movePins.has(pinKey(r)))
        .map((r) => ({
          sql: "UPDATE source_delivery SET pin = ? WHERE project = ? AND source = ? AND pin IS NOT NULL",
          params: [r.number, r.project, r.source],
        })),
      ...removed.map((r) => ({ sql: "DELETE FROM source_delivery WHERE project = ? AND source = ?", params: [r.project, r.source] })),
      ...deletedProjects.map((project) => ({ sql: "DELETE FROM source_delivery WHERE project = ?", params: [project] })),
      ...extra(title),
      ...(removal ? removalStatements(removal) : []),
    ]);
    await written.catch(async (error: unknown) => {
      if ("fingerprint" in check && error instanceof Raced && (await lastPublish(db)) !== sequence) throw new PublishedSince();
      throw error;
    });
  }

  /**
   * Records `items` as `by` on top of `pending`, each against the published entry it replaces.
   * `allow` sees each item before any check on it, so a refused caller learns nothing about entries outside it.
   */
  function recordItems(
    published: Workspace,
    retired: RetiredSource[],
    pending: Change[],
    by: string,
    items: DraftItem[],
    allow?: (ref: string, change: Change | null) => void,
  ): Change[] {
    const publishedByRef = new Map(toEntities(published).map((e) => [entityRef(e), e]));
    const at = now();
    for (const { ref, after } of items) {
      const before = publishedByRef.get(ref) ?? null;
      const subject = after ?? before ?? pending.find((d) => d.ref === ref)?.after;
      const change: Change | null = subject ? { id: crypto.randomUUID(), ref, scope: entityScope(subject), before, after, by, at } : null;
      allow?.(ref, change);
      if (!change) throw new HttpError(404, `Nothing to delete at ${ref}`);
      if (before && after && scopeKey(entityScope(before)) !== scopeKey(entityScope(after))) {
        throw new HttpError(400, "An entry can't move to another layer; delete it and add it there");
      }
      pending = recordChange(pending, change);
    }
    const view = applyChanges(published, pending);
    for (const { after } of items) {
      const problem = !after ? null : after.kind === "project" ? reusedId(after.value, retired) : missingScope(view, after.value.scope);
      if (problem) throw new HttpError(400, problem);
      if (after?.kind === "marker" && duplicateMarker(view, after.value)) {
        throw new HttpError(400, "This layer already turns that entry on or off. Reset it there first.");
      }
    }
    return pending;
  }

  /** A save's items and what `recordItems` checks them against. */
  interface Save {
    items: DraftItem[];
    published: Workspace;
    drafts: Draft[];
    retired: RetiredSource[];
  }

  /** `items` with only what their checks look at: the entries themselves, their projects, and the markers in a marker's layer. */
  async function withRelated(items: DraftItem[]): Promise<Save> {
    const saved = items.flatMap((i) => i.after ?? []);
    const refs = new Set([...items.map((i) => i.ref), ...saved.map((e) => `project:${entityScope(e).project}`)]);
    const markersIn = new Set(saved.filter((e) => e.kind === "marker").map((e) => scopeKey(entityScope(e))));
    const projects = saved.flatMap((e) => (e.kind === "project" ? [e.value.id] : []));
    const [related, retired] = await Promise.all([
      loadRelated(db, [...refs], [...markersIn]),
      projects.length > 0 ? loadRetiredSources(db, projects) : [],
    ]);
    return { items, ...related, retired };
  }

  /**
   * Adds the edits `read` returns to the shared draft, and returns what it checked them against and the drafts after them.
   * Reads again when a publish or another save lands before the write.
   */
  const draft = (me: Person, read: () => Promise<Save>): Promise<Save & { pending: Change[] }> =>
    retryRaced(async () => {
      // Read first, so a publish landing before this write, one removing a locale say, makes it fail.
      const sequence = await lastPublish(db);
      const save = await read();
      const { items, published, drafts, retired } = save;
      if (items.length === 0) return { ...save, pending: drafts };
      const pending = recordItems(published, retired, drafts, me.email, items);
      const refs = [...new Set(items.map((i) => i.ref))];
      const after = new Map(pending.map((d) => [d.ref, d]));
      await commit([draftsAsRead(refs, drafts), ...writeDrafts(refs.map((ref) => [ref, after.get(ref)])), noPublishSince(sequence)]);
      return { ...save, pending };
    });

  /** What `refs` say, given what's published and the drafts on top. */
  function entriesNow<D extends Change>(refs: Iterable<string>, published: Workspace, drafts: D[]): FoundEntries<D> {
    const byRef = new Map(drafts.map((d) => [d.ref, d]));
    const entries = new Map(toEntities(published).map((e) => [entityRef(e), e]));
    const now: FoundEntries<D> = { drafts: [], gone: [] };
    for (const ref of new Set(refs)) {
      const found = byRef.get(ref);
      if (found) now.drafts.push(found);
      else now.gone.push({ ref, published: entries.get(ref) ?? null });
    }
    return now;
  }

  async function saveDraftRoute(me: Person, body: Record<string, unknown>): Promise<Response> {
    const items = seenItemsOf(body);
    const refs = new Set(items.map((i) => i.ref));
    const saved = items.flatMap((i) => (i.after ? [entityScope(i.after)] : []));
    try {
      const { published, drafts, pending } = await draft(me, async () => {
        const save = await withRelated(items);
        const texts = new Map(toEntities(applyChanges(save.published, save.drafts)).map((e) => [entityRef(e), e]));
        const unseen = items.flatMap(({ ref, base, after }) => {
          const text = texts.get(ref) ?? null;
          return sameText(text, base) || sameText(text, after) ? [] : [ref];
        });
        if (unseen.length > 0) throw new Conflict(entriesNow(unseen, save.published, save.drafts));
        return save;
      });
      // A deleted draft of an entry nobody published leaves nothing else that says where it was.
      const replaced = drafts.flatMap((d) => (refs.has(d.ref) ? [d.scope] : []));
      return json(await entriesAnswer(entriesNow(refs, published, pending), [...saved, ...replaced]));
    } catch (error) {
      if (error instanceof Conflict) return json({ error: error.message, ...(await entriesAnswer(error.now, saved)) }, 409);
      throw error;
    }
  }

  /**
   * `now` with the marks of the glossaries it and `saved` are in, read after the write: they cover edits by others from before and
   * after it, and the app loads a layer again when its own drafts with `now` in them give another mark.
   */
  async function entriesAnswer(now: FoundEntries<Change>, saved: Scope[]): Promise<EntriesAnswer> {
    const scopes = [
      ...saved,
      ...now.drafts.map((d) => d.scope),
      ...now.gone.flatMap((g) => (g.published ? [entityScope(g.published)] : [])),
    ];
    const layers = [...new Set(scopes.flatMap(layersFor).map(scopeKey))];
    const sources = [...new Set(scopes.filter((s) => s.source !== ALL_SOURCES).map((s) => `${s.project}:${s.source}`))];
    const [rows, marks, filled] = await Promise.all([
      loadDraftRows(db, "WHERE ref IN (SELECT value FROM json_each(?))", [JSON.stringify(now.drafts.map((d) => d.ref))]),
      marksOf(db, layers),
      sourcesWithEntries(db, sources),
    ]);
    const textKey = (d: Change): string => JSON.stringify([d.ref, d.before, d.after]);
    const placed = new Map(rows.map(toPlacedDraft).map((d) => [textKey(d), d]));
    return {
      // Someone may have stored another text since. This answers the one it was asked about, with a version no draft has, so the
      // next save or publish from here is still told about theirs. It's no hex number, so the app's mark never matches either.
      drafts: now.drafts.map((d) => {
        const { version, stored } = placed.get(textKey(d)) ?? { version: "replaced", stored: 0 };
        return { ...d, version, stored };
      }),
      gone: now.gone,
      ...marks,
      sourcesWithEntries: Object.fromEntries(sources.map((s) => [s, filled.includes(s)])),
    };
  }

  const formatOf = (value: unknown, capability: "import" | "export"): GlossaryFormat => {
    const format = formats.find((f) => f.id === value && f[capability]);
    if (!format) throw new HttpError(400, `No format ${String(value)} that can ${capability}`);
    return format;
  };

  /** What `format` makes of a file, and what a save of that is checked against. */
  async function readImport(format: GlossaryFormat, content: string, target: Scope): Promise<{ parsed: Entity[]; save: Save }> {
    // A format sees the shared lists, the target's project and each project it turns out to write into.
    const loaded = new Set([SHARED, target.project]);
    for (;;) {
      const view = await loadView(db, [...loaded]);
      const workspace = applyChanges(view.published, view.drafts);
      const missing = missingScope(workspace, target);
      if (missing) throw new HttpError(400, missing);
      let entities: Entity[];
      try {
        entities = format.import?.({ content, target, workspace }) ?? [];
      } catch (error) {
        throw new HttpError(400, `Couldn't import this file: ${error instanceof Error ? error.message : String(error)}`);
      }
      // Plugins are trusted code, but their output goes through the same checks as the UI's.
      if (!Array.isArray(entities)) throw new HttpError(400, `The ${format.label} format returned no entries`);
      if (entities.length > 5000) throw new HttpError(413, "Import at most 5000 entries at a time");
      const parsed = entities.map(parseEntity);
      const named = parsed.map((e) => entityScope(e).project).filter((p) => !loaded.has(p) && workspace.projects[p]);
      if (named.length > 0) {
        for (const project of named) loaded.add(project);
        continue;
      }

      const save = await withRelated(parsed.map((after) => ({ ref: entityRef(after), after })));
      const refs = new Set(parsed.map(entityRef));
      // An entry with one of these ids can be somewhere the format hasn't looked yet.
      const elsewhere = [
        ...toEntities(save.published)
          .filter((e) => refs.has(entityRef(e)))
          .map(entityScope),
        ...save.drafts.filter((d) => refs.has(d.ref)).map((d) => d.scope),
      ]
        .map((s) => s.project)
        .filter((p) => !loaded.has(p));
      if (elsewhere.length > 0) {
        for (const project of elsewhere) loaded.add(project);
        continue;
      }
      // A draft saved since the format looked would be overwritten by what it made of the older text, and one of a
      // project's record changes whether the project the format wrote into was there.
      const read = new Set([...refs, ...parsed.map((e) => `project:${entityScope(e).project}`)]);
      const seen = new Map(view.drafts.map((d) => [d.ref, d.version]));
      const now = new Map(save.drafts.map((d) => [d.ref, d.version]));
      if ([...read].some((ref) => seen.get(ref) !== now.get(ref))) throw new Raced(KEEPS_CHANGING);
      return { parsed, save };
    }
  }

  async function importRoute(me: Person, body: Record<string, unknown>): Promise<Extra> {
    const format = formatOf(body.format, "import");
    const target = scope(body.scope, "scope");
    const content = string(body.content, "content", 5_000_000);
    let conflicts: Entity[] = [];
    let theirs: Draft[] = [];
    const { items } = await draft(me, async () => {
      const { parsed, save } = await readImport(format, content, target);
      // Someone else's draft stays, unless the file says the same. The person importing sees both and chooses.
      const others = new Map(save.drafts.filter((d) => d.by !== me.email).map((d) => [d.ref, d.after]));
      const differs = (e: Entity): boolean => {
        const text = others.get(entityRef(e));
        return text !== undefined && !sameText(text, e);
      };
      conflicts = parsed.filter(differs);
      const left = new Set(conflicts.map(entityRef));
      theirs = save.drafts.filter((d) => left.has(d.ref));
      return { ...save, items: save.items.filter(({ after }) => after && !differs(after)) };
    });
    return { imported: items.length, conflicts, theirs };
  }

  async function exportRoute(url: URL): Promise<Response> {
    const format = formatOf(url.searchParams.get("format"), "export");
    const project = url.searchParams.get("project") === SHARED ? SHARED : id(url.searchParams.get("project"), "project");
    const loc = locale(url.searchParams.get("locale"), "locale");
    const [records, shared, own, releases] = await Promise.all([
      loadEntries(db, "WHERE ref GLOB 'project:*'", []),
      loadEntriesOf(db, SHARED),
      project === SHARED ? [] : loadEntriesOf(db, project),
      loadReleases(db),
    ]);
    const workspace = workspaceOf(records, shared, own);
    let file;
    try {
      file = format.export?.({ workspace, releases, project, locale: loc });
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : String(error));
    }
    if (!file) throw new HttpError(400, "Nothing to export");
    return new Response(file.content, {
      headers: {
        "content-type": `${file.contentType}; charset=utf-8`,
        "content-disposition": `attachment; filename="${file.name.replace(/[^\w.-]/g, "_")}"`,
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
      },
    });
  }

  /** The changes in the drafts someone saw. `takeDrafts` checks them again in the write. */
  async function pickDrafts(seen: SeenDraft[]): Promise<Change[]> {
    if (seen.length === 0) throw new HttpError(400, "Pick at least one pending change");
    const drafts = await loadDraftsOf(
      db,
      seen.map((s) => s.ref),
    );
    const versions = new Map(drafts.map((d) => [d.ref, d.version]));
    if (seen.some((s) => versions.get(s.ref) !== s.version)) throw new HttpError(409, UNSEEN_DRAFTS);
    return drafts.map(({ version: _version, ...change }) => change);
  }

  async function headlinesRoute(body: Record<string, unknown>): Promise<Response> {
    const refs: unknown[] = Array.isArray(body.refs) ? body.refs : [];
    if (refs.length === 0 || refs.length > HEADLINES_AT_ONCE) throw new HttpError(400, `Send between 1 and ${HEADLINES_AT_ONCE} refs`);
    return json({
      headlines: await headlines(
        db,
        refs.map((ref, i) => string(ref, `refs[${i}]`, 300)),
      ),
    });
  }

  async function fullDraftRoute(ref: string): Promise<Response> {
    const found = await fullDraft(db, ref);
    if (!found) throw new HttpError(404, "This draft is no longer there.");
    return json(found);
  }

  /** `movePins` lists the pinned sources whose pin should follow the release this publish cuts for them. */
  async function movePinsOf(me: Person, body: Record<string, unknown>): Promise<Set<string>> {
    const retired = await loadRetiredSources(db);
    const items: unknown[] = Array.isArray(body.movePins) ? body.movePins : [];
    const sources = items.map((item, i) => {
      const pin = object(item, `movePins[${i}]`);
      return { project: id(pin.project, `movePins[${i}].project`), source: id(pin.source, `movePins[${i}].source`) };
    });
    const denied = sources.filter((s) => !canPin(me, s, retired));
    if (denied.length > 0) throw new HttpError(403, `You can't move the pin of ${[...new Set(denied.map(pinKey))].join(", ")}`);
    return new Set(sources.map(pinKey));
  }

  async function publishRoute(me: Person, body: Record<string, unknown>): Promise<Extra> {
    // A tab from before previews has none, and can't say what its user saw.
    if (body.fingerprint === undefined) throw new HttpError(400, OLD_PAGE);
    const seen = seenDrafts(body);
    const changes = await pickDrafts(seen);
    const note = noteOf(body);
    const fingerprint = string(body.fingerprint, "fingerprint", 100);
    await publish(
      me,
      changes,
      note,
      await movePinsOf(me, body),
      (names) => [...takeDrafts(seen, { mayBeGone: false }), event(me, "publish", `${me.name} published ${names}`, note)],
      { fingerprint, drafts: seen },
    );
    return NOTHING_ELSE;
  }

  /** What a publish, an approval or a change to a project would do. It writes nothing, and a publish checks everything again. */
  async function previewRoute(me: Person, body: Record<string, unknown>): Promise<Response> {
    const { drafts, request, project } = body;
    if ([drafts, request, project].filter((asked) => asked !== undefined).length !== 1)
      throw new HttpError(400, "Send one of drafts, request and project");
    const context: PreviewContext = { db, me, isAdmin, models: catalog };
    if (drafts !== undefined) {
      const seen = seenDrafts(body);
      // Read before everything else, so a publish that lands between two reads leaves a fingerprint that is too old.
      const sequence = await lastPublish(db);
      return json(await previewDrafts(context, sequence, await pickDrafts(seen), seen));
    }
    if (request !== undefined) return json(await previewRequest(context, await pendingRequest(id(request, "request"))));
    const { id: projectId, after } = object(project, "project");
    const next = after === null ? null : parseEntity({ kind: "project", value: after });
    if (next && (next.kind !== "project" || next.value.id !== projectId))
      throw new HttpError(400, "project.after must have the id in project.id");
    return json({ removes: await previewProject(context, id(projectId, "project.id"), next?.kind === "project" ? next.value : null) });
  }

  /** Stores a pending request for `changes` with what it would publish now. Returns its id. */
  async function submitRequest(by: Actor, changes: Change[], note: string, extra: SqlStatement[]): Promise<string> {
    // D1 rejects rows over 2 MB; non-ASCII text can take 3 bytes per character.
    if (new TextEncoder().encode(JSON.stringify([changes, summarizeChanges(changes)])).length > 1_900_000) {
      throw new HttpError(413, "These changes are too big for one request. Split them into smaller requests.");
    }
    const changed = await loadChanged(db, changes);
    const impact = await impactOf(workspaceOf(changed), changes);
    const request: ApprovalRequest = {
      id: crypto.randomUUID(),
      by: by.email,
      at: now(),
      note,
      changes,
      status: "pending",
      settledBy: null,
      settledAt: null,
      comment: "",
      preview: await digestOfParts(await projectParts(db, changes, changed), impact),
    };
    await commit(
      [
        saveRequest(request),
        ...extra,
        event(by, "request", `${by.name} asked to publish ${plural(changes.length, "change")}`, note, request.id),
      ],
      RACED_SAVE,
    );
    return request.id;
  }

  async function requestRoute(me: Person, body: Record<string, unknown>): Promise<Extra> {
    const seen = seenDrafts(body);
    const sequence = await lastPublish(db);
    await submitRequest(me, await pickDrafts(seen), noteOf(body), [...takeDrafts(seen, { mayBeGone: false }), noPublishSince(sequence)]);
    return NOTHING_ELSE;
  }

  /** glossary:draft: the items become an approval request straight away, never drafts in the shared pool. */
  async function machineRequestRoute(caller: MachineCaller, body: Record<string, unknown>): Promise<Response> {
    const { account } = caller;
    const items = itemsOf(body);
    const note = noteOf(body);
    const sequence = await lastPublish(db);
    const [changed, retired] = await Promise.all([loadChanged(db, items), loadRetiredSources(db)]);
    const published = workspaceOf(changed);
    const actor = actorOf(caller);
    const changes = recordItems(published, retired, [], actor.email, items, (ref, change) => {
      // Missing entries and layers outside the grants get the same answer.
      if (!change || !changeScopes(change).every((s) => accountCan(account, "glossary:draft", s, retired))) {
        throw new HttpError(403, `This service account can't draft ${ref}`);
      }
    });
    if (changes.length === 0) throw new HttpError(400, "Nothing to request: every item matches what's published");
    const id = await submitRequest(actor, changes, note, [noPublishSince(sequence)]);
    return json({ id, status: "pending" });
  }

  /** A service account withdraws only its own pending requests; nothing returns to the shared draft. */
  async function machineWithdrawRoute(caller: MachineCaller, requestId: string): Promise<Response> {
    // Requests belong to the account, so any of its keys or identities can withdraw them.
    const actor = actorOf(caller);
    const request = await loadRequest(db, requestId);
    // Someone else's request and a missing one look the same.
    if (request?.by !== actor.email) throw new HttpError(404, "This service account has no such request");
    if (request.status !== "pending") throw new HttpError(409, REQUEST_CLOSED);
    await commit([
      saveRequest({ ...request, status: "withdrawn", settledBy: actor.email, settledAt: now(), comment: "" }),
      event(actor, "request", `${actor.name} withdrew a request`, "", request.id),
    ]);
    return json({ id: request.id, status: "withdrawn" });
  }

  /** Sends a request's changes back to the draft, keeping any newer edit to the same entry on top. */
  async function returnToDraft(request: ApprovalRequest): Promise<SqlStatement[]> {
    const refs = request.changes.map((c) => c.ref);
    const drafts = await loadDraftsOf(db, refs);
    return [
      draftsAsRead(refs, drafts),
      ...writeDrafts(
        request.changes.map((returned) => {
          const newer = drafts.find((d) => d.ref === returned.ref);
          return [returned.ref, newer ? recordChange([returned], newer)[0] : returned];
        }),
      ),
    ];
  }

  async function pendingRequest(requestId: string): Promise<ApprovalRequest> {
    const request = await loadRequest(db, requestId);
    if (!request) throw new HttpError(404, "No such request");
    if (request.status !== "pending") throw new HttpError(409, REQUEST_CLOSED);
    return request;
  }

  async function settle(me: Person, requestId: string, action: string, body: Record<string, unknown>): Promise<void> {
    const request = await pendingRequest(requestId);
    const requester = await nameOf(request.by);
    const settled = (status: ApprovalRequest["status"], comment = ""): SqlStatement =>
      saveRequest({ ...request, status, settledBy: me.email, settledAt: now(), comment });

    if (action === "withdraw") {
      if (request.by !== me.email) throw new HttpError(403, "Only the person who asked can withdraw a request");
      await commit(
        [settled("withdrawn"), ...(await returnToDraft(request)), event(me, "request", `${me.name} withdrew a request`, "", request.id)],
        undefined,
        NO_ROOM_TO_RETURN,
      );
      return;
    }
    assertCanPublish(me, request.changes, await loadRetiredSources(db));
    if (action === "return") {
      const comment = noteOf(body, "comment");
      await commit(
        [
          settled("changes", comment),
          // A service account's changes never enter the shared draft; it submits again instead.
          ...(isServiceAccount(request.by) ? [] : await returnToDraft(request)),
          event(me, "request", `${me.name} asked ${requester} for changes`, comment, request.id),
        ],
        undefined,
        NO_ROOM_TO_RETURN,
      );
      return;
    }
    const note = noteOf(body) || request.note;
    const confirmed = confirmOf(body);
    // Drafts made while the request waited were based on the old published entry; rebase them onto what this publishes.
    // A person's request took its drafts out, but a service account's left older ones, which must conflict instead.
    const refs = request.changes.map((c) => c.ref);
    const drafts = await loadDraftsOf(db, refs);
    const waited = (d: Change): boolean => !isServiceAccount(request.by) || d.at > request.at;
    const rebased = request.changes.flatMap((change) => {
      const newer = drafts.find((d) => d.ref === change.ref);
      // A draft of the same id in another layer stays unrebased, so publishing it conflicts instead of moving the entry.
      if (!newer || !waited(newer) || scopeKey(newer.scope) !== scopeKey(change.scope)) return [];
      const [kept] = recordChange([], rebaseOnto(newer, change));
      // Not held to the drafts' limit: publishing always works, and only drafts already there are rewritten.
      return [kept ? saveDraft(kept) : { sql: "DELETE FROM drafts WHERE ref = ?", params: [change.ref] }];
    });
    await publish(
      me,
      request.changes,
      note,
      await movePinsOf(me, body),
      (names) => [
        settled("approved"),
        draftsAsRead(refs, drafts),
        ...rebased,
        event(
          me,
          "publish",
          `${me.name} approved and published ${names}`,
          [`Requested by ${requester}`, note].filter(Boolean).join(" · "),
          request.id,
        ),
      ],
      { requested: request.preview, confirmed, requestId: request.id },
    );
  }

  async function settleRoute(me: Person, requestId: string, action: string, body: Record<string, unknown>): Promise<Extra> {
    await retryRaced(() => settle(me, requestId, action, body));
    return NOTHING_ELSE;
  }

  /** Keeps flagged entries as they are. Changes no bundle, so it applies at once for people who can publish the entry's layer. */
  async function keepRoute(me: Person, body: Record<string, unknown>): Promise<Extra> {
    const items: unknown[] = Array.isArray(body.flags) ? body.flags : [];
    if (items.length === 0 || items.length > 5000) throw new HttpError(400, "Send between 1 and 5000 flags");
    const [flags, retired] = await Promise.all([loadReviews(db), loadRetiredSources(db)]);
    const byRef = new Map(
      items.map((item, i) => {
        const f = object(item, `flags[${i}]`);
        return [string(f.ref, `flags[${i}].ref`, 300), string(f.at, `flags[${i}].at`, 100)] as const;
      }),
    );
    // A flag raised again after it was shown needs a fresh look.
    const flagged = flags.filter((flag) => byRef.get(flag.ref) === flag.at).map((flag) => flag.ref);
    const entries = await loadEntries(db, "WHERE ref IN (SELECT value FROM json_each(?))", [JSON.stringify(flagged)]);
    const entities = new Map(entries.map((e) => [e.ref, e.entity]));
    const kept = [...byRef].map(([ref, at]) => {
      const entity = entities.get(ref);
      if (!entity) throw new HttpError(409, "This review changed since you looked. Reload and check it again.");
      return { ref, at, scope: entityScope(entity) };
    });
    const denied = [...new Set(kept.filter((k) => !canPublish(me.grants, k.scope, retired)).map((k) => scopeKey(k.scope)))];
    if (denied.length > 0) throw new HttpError(403, `You can't publish to ${denied.join(", ")}, so you can't keep these entries.`);
    await commit([
      ...kept.map((k) => ({ sql: "DELETE FROM reviews WHERE ref = ? AND at = ?", params: [k.ref, k.at] })),
      event(me, "publish", `${me.name} kept ${kept.length === 1 ? "1 entry" : `${kept.length} entries`} after a parent change`),
    ]);
    return NOTHING_ELSE;
  }

  async function pinRoute(me: Person, project: string, body: Record<string, unknown>): Promise<Extra> {
    const retired = await loadRetiredSources(db);
    const source = id(body.source, "source");
    if (!canPin(me, { project, source }, retired))
      throw new HttpError(403, `You can't change how ${pinKey({ project, source })} is delivered`);
    const config = await loadProject(db, project);
    if (!config) throw new HttpError(404, `No project called ${project}`);
    if (!config.sources.some((x) => x.id === source)) throw new HttpError(404, `${config.name} has no source ${source}`);
    const label = sourceLabel(config, source);
    const pin = body.release === null ? null : body.release;
    if (pin !== null && (typeof pin !== "number" || !(await loadReleases(db, { project, source })).some((r) => r.number === pin))) {
      throw new HttpError(400, `${label} has no release ${String(pin)}`);
    }
    await commit([
      {
        sql: "INSERT INTO source_delivery (project, source, pin) VALUES (?, ?, ?) ON CONFLICT(project, source) DO UPDATE SET pin = excluded.pin",
        params: [project, source, pin],
      },
      event(
        me,
        "delivery",
        pin === null ? `${me.name} moved ${label} to the latest release` : `${me.name} pinned ${label} to release ${pin}`,
      ),
    ]);
    return NOTHING_ELSE;
  }

  async function peopleRoute(me: Person, body: Record<string, unknown>): Promise<Extra> {
    if (!admins.has(me.email)) throw new HttpError(403, "Only admins can manage people");
    if (!Array.isArray(body.grants)) throw new HttpError(400, "grants must be a list");
    const grants: unknown[] = body.grants;
    const person: Person = {
      email: string(body.email, "email", 320).trim().toLowerCase(),
      name: string(body.name, "name", 200),
      grants: grants.map((g, i) => publishGrant(g, `grants[${i}]`)),
    };
    if (!person.email.includes("@")) throw new HttpError(400, "email must be an email address");
    await commit([savePerson(person), event(me, "people", `${me.name} updated ${person.name}'s publish rights`)]);
    return NOTHING_ELSE;
  }

  /** Sets or resets one layer's model settings. They apply at once: no draft, no approval and no release. */
  async function modelSettingsRoute(me: Person, body: Record<string, unknown>): Promise<Response | Extra> {
    if (!catalog) throw new HttpError(400, "This installation has no models configured");
    const target = scope(body.scope, "scope");
    const settings = body.settings === null ? null : modelSettings(body.settings, catalog);
    const revision = body.revision ?? 0;
    if (typeof revision !== "number" || !Number.isInteger(revision) || revision < 0)
      throw new HttpError(400, "revision must be a whole number");
    // Read before the rest, so a publish or settings change landing after these reads makes this write fail.
    const [publishNumber, changeNumber] = await Promise.all([lastPublish(db), lastModelSettingChange(db)]);
    const [projects, rows, retired] = await Promise.all([loadProjects(db), loadModelSettings(db), loadRetiredSources(db)]);
    const published = { projects };
    const name = layerName(published, target);
    if (!canPublish(me.grants, target, retired))
      throw new HttpError(403, `You can't change model settings for ${name}: that needs publish rights on it`);
    const current = rows.find((r) => scopeKey(r.scope) === scopeKey(target));
    // A stored row stays resettable where nobody can save it, a shared locale no project lists say.
    const missing =
      !settings && current
        ? null
        : (missingScope(published, target) ??
          (liveLayer(published, target)
            ? null
            : `${layerName(published, { ...target, locale: ALL_LOCALES })} doesn't use ${target.locale}`));
    if (missing) throw new HttpError(400, missing);
    if ((current?.revision ?? 0) !== revision)
      throw new HttpError(409, `Someone changed the model settings for ${name} since you loaded them. Reload and try again.`);
    if (!settings && !current) return NOTHING_ELSE;
    const edit = checkModelSettingsEdit(catalog, published, rows, target, settings);
    if (edit.problems.length > 0) throw new HttpError(400, edit.problems.join(" "));
    if (edit.breaks.length > 0) {
      const messages = shownBreaks(edit.breaks).map((b) => describeBreak(catalog, published, b, target));
      return json({ error: `This change would break model settings elsewhere. ${messages.join(" ")}`, breaks: edit.breaks }, 409);
    }
    const before = current ? modelSettingsSummary(catalog, current.settings) : "";
    const after = settings ? modelSettingsSummary(catalog, settings) : "";
    const number = changeNumber + 1;
    try {
      await db.batch([
        insertModelSettingChange(number, publishNumber),
        settings ? saveModelSettings({ scope: target, settings, revision: number }) : deleteModelSettings(target),
        event(
          me,
          "models",
          `${me.name} ${settings ? "changed" : "reset"} the model settings for ${name}`,
          [after || "Inherits everything", before && `was: ${before}`].filter(Boolean).join(" · "),
        ),
      ]);
    } catch (error) {
      const message = String(error);
      // Only the change counter's guards: a duplicate number, or a NULL publish when another publish landed.
      if (message.includes("model_setting_changes.number") || message.includes("model_setting_changes.publish"))
        throw new HttpError(409, "Someone changed model settings or published at the same time. Reload and try again.");
      throw error;
    }
    return NOTHING_ELSE;
  }

  /** Prices hold for the whole installation, so changing one takes the right to publish in every layer below. */
  function pricesFor(me: Person): { catalog: ModelCatalog; prices: ModelPrices } {
    if (!catalog || !prices) throw new HttpError(400, "This installation has no models configured");
    // Only projects and their sources can be retired, never the shared layers.
    if (!canPublish(me.grants, { project: SHARED, source: ALL_SOURCES, locale: ALL_LOCALES }, []))
      throw new HttpError(403, "You can't change model prices: that needs publish rights on Shared · all locales");
    return { catalog, prices };
  }

  /** Sets one model's price for estimates, over any other source, or removes the one set here. The last save wins. */
  async function modelPriceRoute(me: Person, body: Record<string, unknown>): Promise<Extra> {
    const { catalog, prices } = pricesFor(me);
    const model = string(body.model, "model", 200);
    if (!catalog.available.some((m) => m.id === model)) throw new HttpError(400, "model must be one this installation offers");
    const price = body.price === null ? null : modelPrice(body.price, "price");
    const before = await prices.priced({ strict: true });
    const old = before.catalog.available.find((m) => m.id === model)?.price;
    const entered = before.from.some((p) => p.model === model && p.source === SCREEN);
    if (!price && !entered) return NOTHING_ELSE;
    const name = modelLabel(catalog, model);
    await db.batch([
      price ? saveModelPrices([{ model, source: SCREEN, price }], Date.now()) : deleteModelPrice(model, SCREEN),
      event(
        me,
        "models",
        price ? `${me.name} set the price of ${name}` : `${me.name} removed the price set for ${name}`,
        [price && priceSummary(price), old && `was: ${priceSummary(old)}`].filter(Boolean).join(" · "),
      ),
    ]);
    return NOTHING_ELSE;
  }

  /** Reads the price sources now. The answer has no state, so the web app can send this beside its other changes. */
  async function refetchPricesRoute(me: Person): Promise<Response> {
    const { prices } = pricesFor(me);
    if (!prices.refetchable) throw new HttpError(400, "This installation has no source to read prices from");
    const result = await prices.refetch((failed) =>
      event(me, "models", `${me.name} updated the model prices`, failed.length > 0 ? `Couldn't read: ${failed.join(", ")}` : ""),
    );
    if ("failed" in result) return json(result);
    const { waitSeconds, updated } = result;
    const why = updated ? "Prices were just updated." : "Prices are being read, or a source just failed.";
    return json({ error: `${why} Try again in ${plural(waitSeconds, "second")}.` }, 429, { "retry-after": String(waitSeconds) });
  }

  function assertAdmin(me: Person): void {
    if (!admins.has(me.email)) throw new HttpError(403, "Only admins can manage service accounts");
  }

  /** A new key for `account`, with the statements that store its hash and record it. The key itself is shown once. */
  async function addKey(
    me: Person,
    account: ServiceAccount,
    value: unknown,
    prefix: string,
  ): Promise<{ id: string; secret: string; writes: SqlStatement[] }> {
    const key: Credential = {
      id: crypto.randomUUID(),
      account: account.id,
      kind: "key",
      ...credentialFields(value, prefix, Date.now()),
      subject: null,
      createdAt: now(),
      createdBy: me.email,
      lastUsedAt: null,
      revokedAt: null,
    };
    const secret = newKey();
    const writes = [
      insertCredential(key, await sha256(secret)),
      event(me, "people", `${me.name} added the key “${key.name}” to ${serviceAccountLabel(account)}`),
    ];
    return { id: key.id, secret, writes };
  }

  async function createAccountRoute(me: Person, body: Record<string, unknown>): Promise<Response> {
    assertAdmin(me);
    const account: ServiceAccount = { id: crypto.randomUUID(), ...accountFields(body), disabled: false };
    // Timed before the key's event, so activity never lists the key as added before the account existed.
    const created = event(me, "people", `${me.name} created ${serviceAccountLabel(account)}`);
    const key = body.key === undefined ? null : await addKey(me, account, body.key, "key.");
    await commit([insertServiceAccount(account), created, ...(key?.writes ?? [])]);
    return json({ id: account.id, ...(key ? { key: { id: key.id, secret: key.secret } } : {}) });
  }

  async function updateAccountRoute(me: Person, accountId: string, body: Record<string, unknown>): Promise<Extra> {
    assertAdmin(me);
    const before = await loadServiceAccount(db, { id: accountId });
    if (!before) throw new HttpError(404, "No such service account");
    if (typeof body.disabled !== "boolean") throw new HttpError(400, "disabled must be true or false");
    const after: ServiceAccount = { ...before, ...accountFields(body), disabled: body.disabled };
    const verb = after.disabled === before.disabled ? "updated" : after.disabled ? "disabled" : "enabled";
    await commit([updateServiceAccount(after), event(me, "people", `${me.name} ${verb} ${serviceAccountLabel(after)}`)]);
    return NOTHING_ELSE;
  }

  async function adminAccount(me: Person, accountId: string): Promise<ServiceAccount> {
    assertAdmin(me);
    const account = await loadServiceAccount(db, { id: accountId });
    if (!account) throw new HttpError(404, "No such service account");
    return account;
  }

  /** Rotation without downtime: add a key, move callers to it, then revoke the old one. */
  async function addKeyRoute(me: Person, accountId: string, body: Record<string, unknown>): Promise<Response> {
    const key = await addKey(me, await adminAccount(me, accountId), body, "");
    await commit(key.writes);
    return json({ id: key.id, secret: key.secret });
  }

  /** Lets a machine identity the deployment verifies, such as an Access service token, act as the account. */
  async function linkIdentityRoute(me: Person, accountId: string, body: Record<string, unknown>): Promise<Extra> {
    const account = await adminAccount(me, accountId);
    const identity: Credential = {
      id: crypto.randomUUID(),
      account: account.id,
      kind: "identity",
      ...credentialFields(body, "", Date.now()),
      subject: machineSubject(body.subject, "subject"),
      createdAt: now(),
      createdBy: me.email,
      lastUsedAt: null,
      revokedAt: null,
    };
    try {
      await db.batch([
        insertCredential(identity, null),
        event(
          me,
          "people",
          `${me.name} linked “${identity.name}” to ${serviceAccountLabel(account)}`,
          `Machine identity ${identity.subject}`,
        ),
      ]);
    } catch (error) {
      // Only the subject can collide: ids are random and identities store no secret.
      if (String(error).includes("UNIQUE")) throw new HttpError(409, "That machine identity is already linked. Revoke that link first.");
      throw error;
    }
    return NOTHING_ELSE;
  }

  async function revokeRoute(me: Person, accountId: string, credentialId: string): Promise<Extra> {
    const account = await adminAccount(me, accountId);
    const [credential] = await loadCredentials(db, { id: credentialId });
    if (credential?.account !== account.id) throw new HttpError(404, "This service account has no such key or identity");
    if (credential.revokedAt !== null) throw new HttpError(409, "This is already revoked");
    const what = credential.kind === "key" ? "key" : "linked identity";
    await commit([
      revokeCredential(credential.id, now(), me.email),
      event(me, "people", `${me.name} revoked the ${what} “${credential.name}” of ${serviceAccountLabel(account)}`),
    ]);
    return NOTHING_ELSE;
  }

  /**
   * The account and credential a machine request proves: a `cst_` key sent as a Bearer token, or else a machine identity
   * the deployment verified and an admin linked. A route with a time limit brings its own `from`.
   */
  async function machineCaller(request: Request, context: RequestContext, from = { db, identity }): Promise<MachineCaller> {
    const { db, identity } = from;
    const authorization = request.headers.get("authorization");
    let caller: MachineCaller | null = null;
    if (authorization !== null) {
      // A sent key is all that counts, so a wrong one never falls back to a machine identity.
      const key = /^Bearer (.+)$/i.exec(authorization)?.[1];
      caller = key && KEY.test(key) ? await loadCaller(db, { secretHash: await sha256(key) }) : null;
    } else {
      const who = await identity(request);
      caller = who && "machine" in who ? await loadCaller(db, { subject: who.machine }) : null;
    }
    const at = now();
    if (!caller || caller.account.disabled || !credentialActive(caller.credential, at)) throw new HttpError(401, NO_SERVICE_ACCOUNT);
    context.serviceAccountId = caller.account.id;
    const { lastUsedAt } = caller.credential;
    if (lastUsedAt === null || Date.parse(at) - Date.parse(lastUsedAt) >= LAST_USED_EVERY_MS) {
      const before = new Date(Date.parse(at) - LAST_USED_EVERY_MS).toISOString();
      await recorded(context, db.batch([touchCredential(caller.credential.id, at, before)]));
    }
    return caller;
  }

  const bundleRoute: Services["bundle"] = async ({ request, context, caller, params: { project, source, release: named } }) => {
    const { account } = caller;
    const [config, retired] = await Promise.all([loadProject(db, project), loadRetiredSources(db)]);
    const scope = { project, source, locale: ALL_LOCALES };
    // Grants for a deleted source cover nothing, so 410 goes to accounts whose grants covered it before it was deleted.
    if (retired.some((r) => r.project === project && r.source === source) && accountCan(account, "glossary:read", scope, [])) {
      return json({ error: `${project}/${source} was deleted` }, 410);
    }
    // A missing project or source and one the account can't read look the same.
    if (!config?.sources.some((s) => s.id === source) || !accountCan(account, "glossary:read", scope, retired)) {
      return json({ error: `No glossary ${project}/${source} for this service account` }, 404);
    }
    const { number, release } = await loadServedRelease(db, { project, source }, named === undefined ? undefined : Number(named));
    const body = release && (await snapshots.get(release.snapshot));
    if (!release || !body) return json({ error: `${project}/${source} has no release ${number ?? "yet"}` }, 404);
    const answer = new Response(body, { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
    // It only asks whether the glossary is there, so it is no download.
    if (request.method === "HEAD") return answer;
    const actor = actorOf(caller);
    // Activity only hears about a release higher than any fetched before, so builds switching between a pin and
    // latest stay quiet. The event goes first: the upsert below raises `highest_release`.
    const delivery = commit([
      insertEvent(
        {
          id: crypto.randomUUID(),
          at: now(),
          by: actor.email,
          type: "delivery",
          title: `${actor.name} fetched ${sourceLabel(config, source)} release ${release.number}`,
          detail: "",
          requestId: null,
          credential: caller.credential.id,
        },
        {
          sql: `NOT EXISTS (SELECT 1 FROM source_delivery WHERE project = ? AND source = ? AND highest_release >= ?)
                AND NOT EXISTS (SELECT 1 FROM retired_sources WHERE project = ? AND source = ?)`,
          params: [project, source, release.number, project, source],
        },
      ),
      {
        // Only while the source exists, so a publish deleting it at the same moment doesn't leave a fetch record behind.
        sql: `INSERT INTO source_delivery (project, source, fetched_at, fetched_release, highest_release)
              SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM retired_sources WHERE project = ? AND source = ?)
              ON CONFLICT(project, source) DO UPDATE SET fetched_at = excluded.fetched_at, fetched_release = excluded.fetched_release,
                highest_release = MAX(COALESCE(source_delivery.highest_release, 0), excluded.highest_release)`,
        params: [project, source, now(), release.number, release.number, project, source],
      },
    ]);
    await recorded(context, delivery);
    return answer;
  };

  /** What a translation needs of the deployment. */
  function modelProvider(): Pick<TranslationServices, "catalog" | "translator"> {
    const { translator } = options;
    if (!catalog || !translator)
      throw new TranslationRequestError("TRANSLATION_OFF", "Translation is off: this installation has no model provider");
    return { catalog, translator };
  }

  async function translateRoute({ request, context, caller, body, startedAt }: AskedByAccount): Promise<Response> {
    const provider = modelProvider();
    const { stopAt } = callTimes(startedAt, requestLimits);
    if (prices) provider.catalog = (await setUp({ db, snapshots }, stopAt, request.signal, () => prices.priced())).catalog;
    const result = await translateContent(
      { ...provider, db, snapshots, capacity: options.capacity, limits: options.models?.limits ?? {}, requestLimits, keepRunning },
      {
        account: caller.account,
        body,
        idempotencyKey: request.headers.get("idempotency-key"),
        requestId: context.requestId,
        startedAt,
        signal: request.signal,
        log: (record) => (context.translation = record),
      },
    );
    const answer = json(
      { requestId: context.requestId, ...result },
      result.code ? TRANSLATION_STATUS[result.code] : 200,
      retryAfter(result.code === "CAPACITY_UNAVAILABLE" ? result.retryAfterSeconds : undefined),
    );
    // Only once the answer is ready, so reading prices can't slow it down.
    if (answer.ok) prices?.refreshWhenDue();
    return answer;
  }

  async function overviewRoute(me: Person): Promise<Response> {
    const answer = json(await overview(me));
    prices?.refreshWhenDue();
    return answer;
  }

  /** Runs a write that changes what the app shows, and answers the overview, unless the write has an answer of its own. */
  async function written({ me, request }: AskedByPerson, write: Write): Promise<Response> {
    // A page from before an update doesn't ask for the overview and couldn't show it, so it's refused before anything changes.
    if (new URL(request.url).searchParams.get("answer") !== "overview") throw new HttpError(400, OLD_PAGE);
    const answer = await write();
    return answer instanceof Response ? answer : json({ ...(await overview(me)), ...answer });
  }

  const services: Services = {
    db,
    snapshots,
    get admins() {
      return options.admins;
    },
    migrated,
    makeTranslators,
    capacity: options.capacity,
    modelIds: catalog?.available.map(({ id }) => id) ?? [],
    requestLimits,
    bundle: bundleRoute,
  };

  /** Every route: the operations, then those whose code is still here. */
  const routes: readonly Route[] = [
    ...OPERATIONS,
    defineRoute({
      method: "GET",
      path: "/api/v1/openapi.json",
      params: {},
      signIn: "none",
      handle: async () => json((openapi ??= openapiDocument(TRANSLATION_STATUS))),
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/translate",
      params: {},
      signIn: "serviceAccount",
      timed: true,
      assertOffered: () => void modelProvider(),
      body: { maxBytes: () => requestLimits.bytes, coded: true },
      handle: translateRoute,
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/requests",
      params: {},
      signIn: "serviceAccount",
      body: {},
      handle: ({ caller, body }) => machineRequestRoute(caller, body),
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/requests/{id}/withdraw",
      params: { id: ID },
      signIn: "serviceAccount",
      body: "none",
      handle: ({ caller, params }) => machineWithdrawRoute(caller, params.id),
    }),
    defineRoute({
      method: "GET",
      path: "/api/state",
      params: {},
      signIn: "person",
      // Only a page from before an update reads this.
      handle: () => Promise.reject(new HttpError(400, OLD_PAGE)),
    }),
    defineRoute({ method: "GET", path: "/api/overview", params: {}, signIn: "person", handle: ({ me }) => overviewRoute(me) }),
    defineRoute({
      method: "GET",
      path: "/api/glossary",
      params: {},
      signIn: "person",
      handle: async ({ request }) => jsonText(await layerGlossary(db, layerKeys(new URL(request.url).searchParams.getAll("layer")))),
    }),
    defineRoute({
      method: "GET",
      path: "/api/glossary/same",
      params: {},
      signIn: "person",
      handle: async ({ request }) => jsonText(await textGlossary(db, textQuery(new URL(request.url).searchParams))),
    }),
    defineRoute({
      method: "GET",
      path: "/api/export",
      params: {},
      signIn: "person",
      handle: ({ request }) => exportRoute(new URL(request.url)),
    }),
    defineRoute({
      method: "POST",
      path: "/api/import",
      params: {},
      signIn: "person",
      body: {},
      handle: (asked) => written(asked, () => importRoute(asked.me, asked.body)),
    }),
    defineRoute({ method: "GET", path: "/api/drafts", params: {}, signIn: "person", handle: async () => json(await draftList(db)) }),
    defineRoute({
      method: "POST",
      path: "/api/drafts",
      params: {},
      signIn: "person",
      body: {},
      handle: ({ me, body }) => saveDraftRoute(me, body),
    }),
    defineRoute({
      method: "POST",
      path: "/api/drafts/discard",
      params: {},
      signIn: "person",
      body: {},
      handle: (asked) =>
        written(asked, async () => {
          await commit(takeDrafts(seenDrafts(asked.body), { mayBeGone: true }));
          return NOTHING_ELSE;
        }),
    }),
    defineRoute({
      method: "POST",
      path: "/api/drafts/headlines",
      params: {},
      signIn: "person",
      body: {},
      handle: ({ body }) => headlinesRoute(body),
    }),
    defineRoute({
      method: "GET",
      path: "/api/drafts/{ref}",
      params: { ref: REF },
      signIn: "person",
      handle: ({ params }) => fullDraftRoute(params.ref),
    }),
    defineRoute({
      method: "POST",
      path: "/api/preview",
      params: {},
      signIn: "person",
      body: {},
      handle: ({ me, body }) => previewRoute(me, body),
    }),
    defineRoute({
      method: "POST",
      path: "/api/publish",
      params: {},
      signIn: "person",
      body: {},
      handle: (asked) => written(asked, () => publishRoute(asked.me, asked.body)),
    }),
    defineRoute({
      method: "POST",
      path: "/api/requests",
      params: {},
      signIn: "person",
      body: {},
      handle: (asked) => written(asked, () => requestRoute(asked.me, asked.body)),
    }),
    defineRoute({
      method: "GET",
      path: "/api/requests/{id}",
      params: { id: ID },
      signIn: "person",
      handle: async ({ params }) => json(await openedRequest(db, await pendingRequest(params.id))),
    }),
    ...(["approve", "return", "withdraw"] as const).map((action) =>
      defineRoute({
        method: "POST",
        path: `/api/requests/{id}/${action}`,
        params: { id: ID },
        signIn: "person",
        body: {},
        handle: (asked) => written(asked, () => settleRoute(asked.me, asked.params.id, action, asked.body)),
      }),
    ),
    defineRoute({
      method: "POST",
      path: "/api/projects/{project}/pin",
      params: { project: ID },
      signIn: "person",
      body: {},
      handle: (asked) => written(asked, () => pinRoute(asked.me, asked.params.project, asked.body)),
    }),
    defineRoute({
      method: "POST",
      path: "/api/people",
      params: {},
      signIn: "person",
      body: {},
      handle: (asked) => written(asked, () => peopleRoute(asked.me, asked.body)),
    }),
    defineRoute({
      method: "POST",
      path: "/api/reviews/keep",
      params: {},
      signIn: "person",
      body: {},
      handle: (asked) => written(asked, () => keepRoute(asked.me, asked.body)),
    }),
    defineRoute({
      method: "POST",
      path: "/api/model-settings",
      params: {},
      signIn: "person",
      body: {},
      handle: (asked) => written(asked, () => modelSettingsRoute(asked.me, asked.body)),
    }),
    defineRoute({
      method: "POST",
      path: "/api/model-prices",
      params: {},
      signIn: "person",
      body: {},
      handle: (asked) => written(asked, () => modelPriceRoute(asked.me, asked.body)),
    }),
    defineRoute({
      method: "POST",
      path: "/api/model-prices/refresh",
      params: {},
      signIn: "person",
      body: {},
      handle: ({ me }) => refetchPricesRoute(me),
    }),
    defineRoute({
      method: "POST",
      path: "/api/service-accounts",
      params: {},
      signIn: "person",
      body: {},
      handle: ({ me, body }) => createAccountRoute(me, body),
    }),
    defineRoute({
      method: "POST",
      path: "/api/service-accounts/{id}",
      params: { id: ID },
      signIn: "person",
      body: {},
      handle: (asked) => written(asked, () => updateAccountRoute(asked.me, asked.params.id, asked.body)),
    }),
    defineRoute({
      method: "POST",
      path: "/api/service-accounts/{id}/keys",
      params: { id: ID },
      signIn: "person",
      body: {},
      handle: ({ me, params, body }) => addKeyRoute(me, params.id, body),
    }),
    defineRoute({
      method: "POST",
      path: "/api/service-accounts/{id}/identities",
      params: { id: ID },
      signIn: "person",
      body: {},
      handle: (asked) => written(asked, () => linkIdentityRoute(asked.me, asked.params.id, asked.body)),
    }),
    defineRoute({
      method: "POST",
      path: "/api/service-accounts/{id}/credentials/{credential}/revoke",
      params: { id: ID, credential: ID },
      signIn: "person",
      body: {},
      handle: (asked) => written(asked, () => revokeRoute(asked.me, asked.params.id, asked.params.credential)),
    }),
    ...(passkeys ? authRoutes({ db, config: passkeys, admins, event, written, commit }) : []),
  ];

  /** The `body` a route's handler gets. Call it only once the caller has signed in as the route asks. */
  async function bodyOf(route: Route, request: Request, wait: Wait = (step) => step()): Promise<Record<string, unknown>> {
    await wait(async () => route.assertOffered?.(services));
    if (route.method === "GET" || route.body === "none") return {};
    const { maxBytes, coded } = route.body;
    try {
      return await readJson(request, maxBytes?.(services), wait);
    } catch (error) {
      if (!coded || !(error instanceof HttpError)) throw error;
      if (error.status === 400) throw new TranslationRequestError("INVALID_REQUEST", error.message);
      if (error.status === 413) throw new TranslationRequestError("REQUEST_TOO_LARGE", error.message);
      throw error;
    }
  }

  /**
   * Answers a route for service accounts. The time limit of a `timed` one starts here, before the database is ready and the caller is
   * known, so that neither can hold up the answer.
   */
  async function answerAccount(route: Extract<Route, { signIn: "serviceAccount" }>, arrived: Arrived): Promise<Response> {
    const { request, context } = arrived;
    const startedAt = Date.now();
    const admit = async (from?: { db: SqlDatabase; identity: Identity }, wait?: Wait) => ({
      caller: await machineCaller(request, context, from),
      body: await bodyOf(route, request, wait),
    });
    if (!route.timed) {
      await migrated();
      return route.handle({ ...arrived, startedAt, ...(await admit()) }, services);
    }
    const { stopAt } = callTimes(startedAt, requestLimits);
    const admitted = await setUp({ db, snapshots }, stopAt, request.signal, async ({ db, wait }) => {
      await migratedWithin(wait);
      return admit({ db, identity: (from) => wait(() => identity(from)) }, wait);
    });
    return route.handle({ ...arrived, startedAt, ...admitted }, services);
  }

  /** The answer to a request that was refused with a code. */
  function refused(error: TranslationRequestError, context: RequestContext): Response {
    context.translation ??= { code: error.code };
    if (error.cause !== undefined) context.error = errorDetail(error.cause);
    const { message, code, retryAfterSeconds } = error;
    const told = code === "CAPACITY_UNAVAILABLE" ? { retryAfterSeconds } : {};
    return json({ error: message, code, ...told }, TRANSLATION_STATUS[code], retryAfter(retryAfterSeconds));
  }

  /** Lets in whom `route` lets in, reads the body, then runs it. */
  async function answer(route: Route, arrived: Arrived): Promise<Response> {
    const { request, context } = arrived;
    let me: Person | undefined;
    try {
      // Before migrating, so /health answers while storage is down.
      if (route.signIn === "none") return await route.handle({ ...arrived, body: await bodyOf(route, request) }, services);
      if (route.signIn === "serviceAccount") return await answerAccount(route, arrived);
      // Types can't stop a definition without a rule at run time. It lets nobody in.
      if (route.signIn !== "person") throw new Error("This route has no sign-in rule");
      await migrated();
      me = await signedIn(request, context);
      return await route.handle({ ...arrived, me, body: await bodyOf(route, request) }, services);
    } catch (error) {
      if (error instanceof TranslationRequestError) return refused(error, context);
      // People who save something learn that there is no room left. Everyone else gets the 500 of any other error.
      if (!me || route.method === "GET" || !isOutOfRoom(error)) throw error;
      context.error = errorDetail(error);
      throw new HttpError(507, NO_ROOM_LEFT);
    } finally {
      // The passkey routes use the database before anyone has signed in. Health checks and the API document stay off it.
      if (route.signIn !== "none" || route.path.startsWith("/api/auth/")) size.warn();
    }
  }

  return { fetch: routeRequests({ routes, log: options.log, answer }) };
}
