import * as z from "zod";
import { PERMISSIONS } from "../../model.js";
import { MODEL_LIMIT_KEYS } from "../../models.js";
import { openCodes } from "../../translation/codes.js";
import type { ConstellationOverview } from "../handler.js";
import { EXAMPLES } from "./examples.js";
import { type Answer, defineOperation, errorAnswer, refusals } from "./operation.js";
import {
  describes,
  dnt,
  inflectionRules,
  marker,
  marks,
  placedDraft,
  project,
  readme,
  requestFields,
  reviews,
  rule,
  scope,
  sourcesWithEntries,
  term,
} from "./schemas.js";

export const publishGrant = z
  .object({ project: z.string(), source: z.string(), locale: z.string() })
  .meta({ id: "PublishGrant", description: "* matches any." });

const personFields = {
  email: z.string(),
  name: z.string(),
  grants: z.array(publishGrant).describe("Where they publish directly."),
  admin: z.boolean(),
};

const release = z
  .object({
    project: z.string(),
    source: z.string(),
    number: z.int(),
    locales: z.array(z.string()).describe("Locales whose glossary changed."),
    dropped: z.array(z.string()).describe("Locales the content source stopped serving."),
    note: z.string(),
    by: z.string(),
    at: z.string(),
  })
  .meta({ id: "Release" });

const permission = openCodes(PERMISSIONS, {
  translate: "Translate content.",
  "glossary:read": "Fetch glossaries.",
  "glossary:draft": "Ask to publish glossary changes.",
  "usage:read": "Read usage.",
});

export const accountGrant = z.object({ ...publishGrant.shape, permissions: z.array(permission) });

const serviceAccount = z
  .object({
    id: z.string(),
    name: z.string(),
    grants: z.array(accountGrant),
    disabled: z.boolean(),
  })
  .meta({ id: "ServiceAccount" });

const credential = z
  .object({
    id: z.string(),
    account: z.string(),
    kind: openCodes(["key", "identity"], { key: "An API key.", identity: "A linked machine identity." }),
    name: z.string(),
    subject: z.string().nullable().describe("The machine identity an identity links."),
    createdAt: z.string(),
    createdBy: z.string(),
    lastUsedAt: z.string().nullable(),
    expiresAt: z.string().nullable(),
    revokedAt: z.string().nullable(),
  })
  .meta({ id: "Credential", description: "Never holds a key or its hash." });

const sourceDelivery = z
  .object({
    project: z.string(),
    source: z.string(),
    pin: z.int().nullable().describe("Null serves the latest release."),
    fetchedAt: z.string().nullable(),
    fetchedRelease: z.int().nullable(),
  })
  .meta({ id: "SourceDelivery" });

const requestSummary = z.object({ ...requestFields, changeCount: z.int(), scopes: z.array(scope) }).meta({ id: "RequestSummary" });

const activity = z
  .object({
    id: z.string(),
    at: z.string(),
    by: z.string(),
    type: openCodes(["publish", "request", "delivery", "people", "models"], {
      publish: "A publish, or kept reviews.",
      request: "A request to publish.",
      delivery: "A pin or a download.",
      people: "People or service accounts.",
      models: "Model settings or prices.",
    }),
    title: z.string(),
    detail: z.string(),
    requestId: z.string().nullable(),
    credential: z.string().nullable().describe("What a service account acted with."),
  })
  .meta({ id: "ActivityEvent" });

export const price = z
  .object({ inputPerMillion: z.number(), outputPerMillion: z.number(), cachedInputPerMillion: z.number().optional() })
  .meta({ id: "ModelPrice", description: "US dollars per million tokens." });

const limits = Object.fromEntries(MODEL_LIMIT_KEYS.map((key) => [key, z.number()])) as Record<
  (typeof MODEL_LIMIT_KEYS)[number],
  z.ZodNumber
>;

const catalog = z
  .object({
    available: z.array(z.object({ id: z.string(), label: z.string().optional(), price: price.optional() })),
    limits: z.object(limits),
  })
  .meta({ id: "ModelCatalog" });

export const modelSettings = z
  .object({
    chain: z.array(z.string()).optional(),
    allowed: z.array(z.string()).optional(),
    maxTokens: z.number().optional(),
    temperature: z.number().nullable().optional(),
    timeoutMs: z.number().optional(),
    firstTokenTimeoutMs: z.number().optional(),
    idleTimeoutMs: z.number().optional(),
  })
  .meta({ id: "ModelSettings" });

export const overview = describes<ConstellationOverview>()(
  z
    .object({
      ...marks,
      me: z.object(personFields),
      signIn: openCodes(["passkeys", "external"], {
        passkeys: "Constellation signs people in itself.",
        external: "The installation's own sign-in does.",
      }),
      workspace: z
        .object({
          projects: z.record(z.string(), project),
          rules: z.array(rule),
          dnt: z.array(dnt),
          terms: z.array(term),
          readmes: z.array(readme),
          markers: z.array(marker),
          inflections: z.array(inflectionRules),
        })
        .describe("Only projects and inflection rules, as published. The rest comes from /api/glossary."),
      drafts: z.array(placedDraft).describe("Only drafts of projects and inflection rules."),
      releases: z.array(release),
      people: z.array(z.object(personFields)),
      serviceAccounts: z.array(serviceAccount),
      credentials: z.array(credential),
      sourceDelivery: z.array(sourceDelivery),
      retiredSources: z.array(z.object({ project: z.string(), source: z.string() })),
      reviews,
      requests: z.array(requestSummary).describe("Every pending request and the 200 newest."),
      events: z.array(activity),
      formats: z.array(z.object({ id: z.string(), label: z.string(), import: z.boolean(), export: z.boolean() })),
      models: catalog.nullable(),
      modelPrices: z.object({
        from: z.array(z.object({ model: z.string(), source: z.string(), updatedAt: z.string().nullable() })),
        refetchable: z.boolean(),
      }),
      modelSettings: z.array(z.object({ scope, settings: modelSettings, revision: z.int() })),
      database: z
        .object({ usedBytes: z.number(), maxBytes: z.number().nullable(), almostFull: z.boolean() })
        .nullable()
        .describe("For admins only."),
      sourcesWithEntries,
    })
    .meta({ id: "Overview" }),
);

export const ANSWERS_OVERVIEW = "For now the answer is what GET /api/overview answers the same person, which can change with any release.";

/** What most saves answer. */
export const SAVED: Answer = {
  description: `It was saved. ${ANSWERS_OVERVIEW}`,
  schema: overview,
  example: EXAMPLES.overview,
};

export const overviewOperations = [
  defineOperation({
    id: "getOverview",
    method: "GET",
    path: "/api/overview",
    params: {},
    summary: "Get what every screen needs",
    audience: "workspace",
    signIn: "person",
    answers: {
      200: { description: "The overview.", schema: overview, example: EXAMPLES.overview },
      ...refusals("SIGN_IN_REQUIRED"),
      500: errorAnswer("Something went wrong."),
    },
    handle: ({ me }, { overview }) => overview(me),
  }),
];
