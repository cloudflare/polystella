/**
 * The example answers of the workspace's operations, which its screens can use as fixtures. They tell one made-up story: Ada
 * (an admin) has published the Bookshop, and then a new shared rule for the tone, so the Bookshop's own pt-PT one needs a review.
 * Noor (who publishes its pt-PT) has two drafts there, and waits for someone to approve a French term.
 */
import type { ApprovalRequest, Change, Entity } from "../../changes.js";
import { markOf } from "../../marks.js";
import { type AccountGrant, type Project, sourceLocaleOf, sourceLocales } from "../../model.js";
import type { DraftList, FullDraft, OpenedRequest } from "../drafts.js";
import type { DraftsPreview } from "../preview.js";
import type { ConstellationOverview, EntriesAnswer } from "../handler.js";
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

const BUILD_GRANTS: AccountGrant[] = [{ project: "bookshop", source: "*", locale: "*", permissions: ["glossary:read"] }];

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
      grants: BUILD_GRANTS,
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

const SEEN = DRAFTS.map(({ ref, version }) => ({ ref, version }));
const ADDED_AGAIN: PlacedDraft = { ...ADDED, version: "3333333333333333", stored: 3 };

/** Visibly made up, like every key, link and passkey here: none of them works anywhere. */
const CHALLENGE = "a-made-up-challenge-";
const PASSKEY = "a-made-up-passkey-id";

/** What people send. */
const sent = {
  import: { format: "my-csv", scope: PT, content: "gift card,cartão-presente" },
  saveDrafts: {
    items: [
      { after: EDITED.after, base: EDITED.before },
      { after: ADDED.after, base: null },
    ],
  },
  drafts: { drafts: SEEN },
  headlines: { refs: SEEN.map(({ ref }) => ref) },
  publish: { drafts: SEEN, note: "Basket words", fingerprint: `${MARKS.publish}.${"5c".repeat(32)}` },
  askApproval: { drafts: SEEN, note: "Words for the basket page." },
  approve: { note: "", confirm: "3b".repeat(32) },
  return: { comment: "Use carrinho instead." },
  pin: { source: "default", release: 1 },
  keep: { flags: REVIEWS.map(({ ref, at }) => ({ ref, at })) },
  person: { email: NOOR, name: "Noor", grants: [{ project: "bookshop", source: "*", locale: "pt-PT" }] },
  modelSettings: { scope: SHARED_LAYER, settings: { allowed: ["example-model"] }, revision: 1 },
  modelPrice: { model: "example-model", price: { inputPerMillion: 1, outputPerMillion: 2 } },
  serviceAccount: { name: "Website build", grants: BUILD_GRANTS, key: { name: "CI" } },
  changedServiceAccount: { name: "Website build", grants: BUILD_GRANTS, disabled: true },
  key: { name: "CI, second key", expiresAt: "2099-12-01T09:00:00.000Z" },
  identity: { name: "Deploys", subject: "a-made-up-client-id.access" },
  startRegistration: { email: ADA, name: "Ada" },
  register: {
    credential: {
      id: PASSKEY,
      response: { clientDataJSON: "made-up-client-data-", attestationObject: "made-up-attestation-" },
    },
    name: "Ada",
  },
  signIn: {
    credential: {
      id: PASSKEY,
      response: {
        clientDataJSON: "made-up-client-data-",
        authenticatorData: "made-up-passkey-data",
        signature: "made-up-signature---",
      },
    },
  },
  signInLink: { email: NOOR },
  removedAccess: { email: NOOR },
};

const madeKey = { id: "key-2", secret: "cst_a-made-up-key" };

const settingsBreak = {
  error:
    "This change would break model settings elsewhere. Bookshop · Website · fr-FR uses other-model, which isn't allowed there any more.",
  code: "MODEL_SETTINGS_BREAK",
  breaks: [{ view: { ...FR, source: "default" }, problem: "not-allowed", models: ["other-model"], from: FR }],
  requestId: "2f1c8a4e-7b1d-4c6a-9e2f-5a0d3b8c1e47",
};

const creationOptions = {
  options: {
    challenge: CHALLENGE,
    rp: { name: "Constellation", id: "glossary.example.com" },
    user: { id: "a-made-up-person-id-", name: ADA, displayName: "Ada" },
    pubKeyCredParams: [
      { type: "public-key", alg: -7 },
      { type: "public-key", alg: -257 },
    ],
    timeout: 120000,
    attestation: "none",
    authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "preferred" },
    excludeCredentials: [],
  },
};

const requestOptions = {
  options: { challenge: CHALLENGE, rpId: "glossary.example.com", timeout: 120000, userVerification: "preferred", allowCredentials: [] },
};

const savedDrafts: EntriesAnswer = { ...MARKS, drafts: DRAFTS, gone: [], sourcesWithEntries: {} };

const entriesChanged = {
  error: "Someone else changed this since you opened it. Nothing was saved.",
  code: "ENTRIES_CHANGED",
  ...savedDrafts,
  layers: { "bookshop:all:pt-PT": { drafts: 2, mark: markOf([EDITED.version, ADDED_AGAIN.version]), flags: REVIEWS.length } },
  drafts: [ADDED_AGAIN],
  requestId: "2f1c8a4e-7b1d-4c6a-9e2f-5a0d3b8c1e47",
};

const LINES = [
  { list: "preferredTranslations" as const, source: "basket", entry: "cesto" },
  { list: "preferredTranslations" as const, source: "basket", entry: "carrinho" },
  { list: "preferredTranslations" as const, source: "gift card", entry: "cartão-presente" },
];
const preview: DraftsPreview = {
  publish: { drafts: SEEN, removes: null, fingerprint: sent.publish.fingerprint },
  request: null,
  discarded: [],
  titles: ["basket", "gift card"],
  conflicts: [],
  sources: BOOKSHOP.sources.map(({ id, name }) => ({
    project: BOOKSHOP.id,
    source: id,
    name: `${BOOKSHOP.name} · ${name}`,
    diffs: [{ locale: PT.locale, removed: [0], added: [1, 2] }],
    deleted: false,
    settings: false,
    release: { number: 3, locales: [PT.locale], dropped: [] },
  })),
  lines: LINES,
  unchanged: [],
};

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
  sent,
  savedDrafts,
  entriesChanged,
  headlines: {
    headlines: [
      { ...SEEN[0], kind: "Edited term", title: "basket", by: NOOR, at: DRAFTED_AT },
      { ...SEEN[1], kind: "New term", title: "gift card", by: NOOR, at: DRAFTED_AT },
    ],
  },
  preview,
  settingsBreak,
  pricesRead: { failed: [] },
  madeKey,
  madeServiceAccount: { id: "website-build", key: madeKey },
  creationOptions,
  requestOptions,
  signInLink: { url: "https://glossary.example.com/#sign-in=a-made-up-link" },
  imported: { ...overview, imported: 1, conflicts: [], theirs: [] },
};
