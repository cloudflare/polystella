/**
 * The example answers of the workspace's operations, which its screens can use as fixtures. They tell one made-up story: Ada
 * (an admin) has published the Bookshop, and then a new shared rule for the tone, so the Bookshop's own pt-PT one needs a review.
 * Noor (who publishes its pt-PT) has two drafts there, and waits for someone to approve a French term.
 */
import type { ApprovalRequest, Change, Entity } from "../../changes.js";
import { markOf } from "../../marks.js";
import { type Project, sourceLocaleOf, sourceLocales } from "../../model.js";
import type { DraftList, FullDraft, OpenedRequest } from "../drafts.js";
import type { ConstellationOverview } from "../handler.js";
import type { ReviewFlag } from "../../reviews.js";
import type { LayerGlossary, SameText, WorkspaceSummary } from "../overview.js";
import type { PlacedDraft } from "../store.js";

const ADA = "ada@example.com";
const NOOR = "noor@example.com";
const PUBLISHED_AT = "2026-12-01T09:00:00.000Z";
const TONE_CHANGED_AT = "2026-12-01T15:00:00.000Z";
const DRAFTED_AT = "2026-12-02T10:00:00.000Z";
const ASKED_AT = "2026-12-02T11:00:00.000Z";

const SHARED_LAYER = { project: "shared", source: "all", locale: "global" };
const PT = { project: "bookshop", source: "all", locale: "pt-PT" };
const FR = { project: "bookshop", source: "all", locale: "fr-FR" };

const BOOKSHOP: Project = {
  id: "bookshop",
  name: "Bookshop",
  locales: ["pt-PT", "fr-FR"],
  sourceLocale: "en-GB",
  useShared: { rules: true, dnt: true, terms: true },
  sources: [
    { id: "default", name: "Website" },
    { id: "help", name: "Help centre" },
  ],
};

const tone = (id: string, scope: typeof PT, instruction: string): Entity => ({
  kind: "rule",
  value: { id, ruleId: "tone", scope, category: "Tone", instruction, send: "always", terms: [], pattern: "" },
});
const term = (id: string, scope: typeof PT, source: string, translation: string): Entity => ({
  kind: "term",
  value: { id, scope, source, translation },
});

const INFORMAL = { position: 1000003, entity: tone("tone-pt", PT, "Address the reader as tu.") };
const BASKET = { position: 1000004, entity: term("t1", PT, "basket", "cesto") };

const EDITED: PlacedDraft = {
  id: "change-1",
  ref: "term:t1",
  scope: PT,
  before: BASKET.entity,
  after: term("t1", PT, "basket", "carrinho"),
  by: NOOR,
  at: DRAFTED_AT,
  version: "1111111111111111",
  stored: 1,
};
const ADDED: PlacedDraft = {
  id: "change-2",
  ref: "term:t2",
  scope: PT,
  before: null,
  after: term("t2", PT, "gift card", "cartão-presente"),
  by: NOOR,
  at: DRAFTED_AT,
  version: "2222222222222222",
  stored: 2,
};
const DRAFTS = [EDITED, ADDED];
const REVIEWS: ReviewFlag[] = [{ ref: "rule:tone-pt", reason: "changed", at: TONE_CHANGED_AT }];
const MARKS = {
  publish: 2,
  layers: {
    "bookshop:all:pt-PT": { drafts: DRAFTS.length, mark: markOf(DRAFTS.map((draft) => draft.version)), flags: REVIEWS.length },
  },
};

const ASKED: Change = {
  id: "change-3",
  ref: "term:t3",
  scope: FR,
  before: null,
  after: term("t3", FR, "basket", "panier"),
  by: NOOR,
  at: ASKED_AT,
};
const REQUEST: ApprovalRequest = {
  id: "request-1",
  by: NOOR,
  at: ASKED_AT,
  note: "The French site says panier.",
  changes: [ASKED],
  status: "pending",
  settledBy: null,
  settledAt: null,
  comment: "",
  preview: "3b".repeat(32),
};
const { changes, ...SUMMARY } = REQUEST;

const { sources, ...BOOKSHOP_WITHOUT_SOURCES } = BOOKSHOP;

const workspace: WorkspaceSummary = {
  ...MARKS,
  me: { email: ADA, name: "Ada", admin: true },
  projects: [
    {
      ...BOOKSHOP_WITHOUT_SOURCES,
      sources: sources.map(({ id, name }) => ({
        id,
        name,
        locales: sourceLocales(BOOKSHOP, id),
        sourceLocale: sourceLocaleOf(BOOKSHOP, id),
      })),
    },
  ],
  sourcesWithEntries: [],
};

const { version: _version, stored: _stored, ...ADDED_CHANGE } = ADDED;

const overview: ConstellationOverview = {
  ...MARKS,
  me: { email: ADA, name: "Ada", grants: [{ project: "*", source: "*", locale: "*" }], admin: true },
  signIn: "passkeys",
  workspace: { projects: { bookshop: BOOKSHOP }, rules: [], dnt: [], terms: [], readmes: [], markers: [], inflections: [] },
  drafts: [],
  releases: ["default", "help"].flatMap((source) => [
    {
      project: "bookshop",
      source,
      number: 1,
      locales: ["pt-PT", "fr-FR"],
      dropped: [],
      note: "First release",
      by: ADA,
      at: PUBLISHED_AT,
    },
    {
      project: "bookshop",
      source,
      number: 2,
      locales: ["fr-FR"],
      dropped: [],
      note: "Warmer tone",
      by: ADA,
      at: TONE_CHANGED_AT,
    },
  ]),
  people: [
    { email: ADA, name: "Ada", grants: [], admin: true },
    { email: NOOR, name: "Noor", grants: [{ project: "bookshop", source: "*", locale: "pt-PT" }], admin: false },
  ],
  serviceAccounts: [
    {
      id: "website-build",
      name: "Website build",
      grants: [{ project: "bookshop", source: "*", locale: "*", permissions: ["glossary:read"] }],
      disabled: false,
    },
  ],
  credentials: [
    {
      id: "key-1",
      account: "website-build",
      kind: "key",
      name: "CI",
      subject: null,
      createdAt: PUBLISHED_AT,
      createdBy: ADA,
      lastUsedAt: DRAFTED_AT,
      expiresAt: null,
      revokedAt: null,
    },
  ],
  sourceDelivery: [{ project: "bookshop", source: "default", pin: null, fetchedAt: DRAFTED_AT, fetchedRelease: 2 }],
  retiredSources: [],
  reviews: REVIEWS,
  requests: [{ ...SUMMARY, changeCount: changes.length, scopes: [FR] }],
  events: [
    {
      id: "event-3",
      at: ASKED_AT,
      by: NOOR,
      type: "request",
      title: "Noor asked to publish 1 change",
      detail: REQUEST.note,
      requestId: REQUEST.id,
      credential: null,
    },
    {
      id: "event-2",
      at: TONE_CHANGED_AT,
      by: ADA,
      type: "publish",
      title: "Ada published Bookshop · Website 2, Bookshop · Help centre 2",
      detail: "Warmer tone",
      requestId: null,
      credential: null,
    },
    {
      id: "event-1",
      at: PUBLISHED_AT,
      by: ADA,
      type: "publish",
      title: "Ada published Bookshop · Website 1, Bookshop · Help centre 1",
      detail: "First release",
      requestId: null,
      credential: null,
    },
  ],
  formats: [{ id: "polystella-yaml", label: "PolyStella glossary (YAML)", import: false, export: true }],
  models: {
    available: [{ id: "example-model", label: "Example model", price: { inputPerMillion: 1, outputPerMillion: 2 } }],
    limits: { maxTokens: 131072, temperature: 2, timeoutMs: 600000, firstTokenTimeoutMs: 600000, idleTimeoutMs: 600000 },
  },
  modelPrices: { from: [{ model: "example-model", source: "code", updatedAt: null }], refetchable: false },
  modelSettings: [{ scope: SHARED_LAYER, settings: { chain: ["example-model"] }, revision: 1 }],
  database: { usedBytes: 200000, maxBytes: 500000000, almostFull: false },
  sourcesWithEntries: [],
};

const glossary: LayerGlossary = {
  ...MARKS,
  entries: [INFORMAL, BASKET],
  drafts: DRAFTS,
  reviews: REVIEWS,
  access: { "bookshop:all:pt-PT": { publish: true } },
  people: { [NOOR]: "Noor" },
};

const sameText: SameText = { publish: MARKS.publish, entries: [BASKET], drafts: [EDITED] };

const draftList: DraftList = {
  layers: [{ scope: PT, by: [NOOR], drafts: DRAFTS.map(({ ref, version }): [string, string] => [ref, version]), conflicts: [] }],
};

const draft: FullDraft = { draft: { ...ADDED_CHANGE, version: ADDED.version }, overrides: null };

const request: OpenedRequest = { ...REQUEST, changes: [{ ...ASKED, kind: "New term", title: "basket" }] };

export const EXAMPLES = {
  workspace,
  overview,
  glossary,
  sameText,
  ruleOverrides: { layers: ["shared:all:global", "bookshop:all:pt-PT"] },
  export: [
    "# bookshop release 2, pt-PT",
    '"version": "1"',
    '"doNotTranslate":',
    '  - "Bookshop"',
    '"preferredTranslations":',
    '  "basket": "cesto"',
    '"styleRules":',
    '  - "category": "Tone"',
    '    "instruction": "Address the reader as tu."',
    "",
  ].join("\n"),
  draftList,
  draft,
  request,
};
