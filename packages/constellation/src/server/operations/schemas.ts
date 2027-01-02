import * as z from "zod";
import { CONTENT_FORMATS, MESSAGE_SYNTAXES } from "../../model.js";
import { openCodes } from "../../translation/codes.js";

/** A type with every object written out in one piece, so that two ways of writing the same one compare equal. */
type Plain<T> = T extends object ? { [K in keyof T]: Plain<Exclude<T[K], undefined>> } : T;
type Same<A, B> = (<X>() => X extends A ? 1 : 2) extends <X>() => X extends B ? 1 : 2 ? true : false;

/**
 * `schema`, which only compiles when it describes exactly `Type`, down to every field and code. The schemas describe answers for
 * the API documents and never read one.
 */
export const describes =
  <Type>() =>
  <Schema extends z.ZodType>(
    schema: Schema,
    ..._differs: Same<Plain<z.input<Schema>>, Plain<Type>> extends true ? [] : ["the schema differs from the type"]
  ): Schema =>
    schema;

export const listKind = openCodes(["rules", "dnt", "terms"], {
  rules: "Style rules.",
  dnt: "Do not translate.",
  terms: "Preferred translations.",
});

export const scope = z
  .object({
    project: z.string().describe("A project's id, or shared."),
    source: z.string().describe("A content source's id, or all."),
    locale: z.string().describe("A locale tag, or global for every locale."),
  })
  .meta({ id: "Scope", description: "A layer." });

const entryFlags = {
  ignoreCase: z.boolean().optional(),
  inflections: z.boolean().optional(),
  warnOnly: z.boolean().optional().describe("Unset follows inflections."),
};

export const rule = z
  .object({
    id: z.string(),
    ruleId: z.string().describe("Shared by every override of the same rule."),
    scope,
    category: z.string(),
    instruction: z.string(),
    send: openCodes(["always", "contains", "matches"], {
      always: "Sent with every text.",
      contains: "Sent with texts that contain one of terms.",
      matches: "Sent with texts that match pattern.",
    }),
    terms: z.array(z.string()),
    pattern: z.string(),
  })
  .meta({ id: "Rule" });

export const dnt = z.object({ id: z.string(), scope, term: z.string(), ...entryFlags }).meta({ id: "DoNotTranslate" });

export const term = z
  .object({
    id: z.string(),
    scope,
    source: z.string(),
    translation: z.string().describe("The first approved translation."),
    otherTranslations: z.array(z.string()).optional(),
    warning: z.string().optional(),
    ...entryFlags,
  })
  .meta({ id: "Term" });

export const readme = z.object({ scope, body: z.string() }).meta({ id: "Readme" });

export const marker = z
  .object({
    id: z.string(),
    scope,
    list: listKind,
    key: z.string().describe("A ruleId, or the source text of the entry."),
    ignoreCase: z.boolean().optional().describe("Never for a style rule."),
    state: openCodes(["on", "off"], { on: "Turns the inherited entry back on.", off: "Turns the inherited entry off." }),
  })
  .meta({ id: "Marker", not: { required: ["ignoreCase"], properties: { list: { const: "rules" } } } });

export const contentSource = z
  .object({
    id: z.string(),
    name: z.string(),
    locales: z.array(z.string()).optional().describe("Unset uses all the project's locales."),
    sourceLocale: z.string().optional().describe("Unset uses the project's."),
    format: openCodes(CONTENT_FORMATS, {
      text: "Plain text.",
      catalog: "Message catalog.",
      json: "JSON.",
      yaml: "YAML.",
      toml: "TOML.",
      markdown: "Markdown.",
      mdx: "MDX.",
    }).optional(),
    fields: z.array(z.string()).optional(),
    messageSyntax: openCodes(MESSAGE_SYNTAXES, { polystella: "PolyStella's placeholders.", icu: "ICU messages." }).optional(),
  })
  .meta({ id: "ContentSource" });

export const project = z
  .object({
    id: z.string(),
    name: z.string(),
    locales: z.array(z.string()),
    sourceLocale: z.string().optional(),
    useShared: z.object({ rules: z.boolean(), dnt: z.boolean(), terms: z.boolean() }),
    sources: z.array(contentSource),
  })
  .meta({ id: "Project" });

/** Two texts. Described as a list of exactly two, which client generators read better than a tuple. */
export const pair = z.array(z.string()).length(2) as unknown as z.ZodType<[string, string], [string, string]>;

export const inflectionRules = z
  .object({
    language: z.string(),
    scope,
    suffixes: z.array(pair).optional(),
    words: z.array(z.array(z.string())).optional(),
  })
  .meta({ id: "InflectionRules" });

export const entity = z
  .union([
    z.object({ kind: z.literal("rule"), value: rule }),
    z.object({ kind: z.literal("dnt"), value: dnt }),
    z.object({ kind: z.literal("term"), value: term }),
    z.object({ kind: z.literal("readme"), value: readme }),
    z.object({ kind: z.literal("marker"), value: marker }),
    z.object({ kind: z.literal("project"), value: project }),
    z.object({ kind: z.literal("inflection"), value: inflectionRules }),
  ])
  .meta({ id: "Entity" });

export const changeFields = {
  id: z.string(),
  ref: z.string().describe("kind:id, one pending change per entry."),
  scope,
  before: entity.nullable().describe("Null for a new entry."),
  after: entity.nullable().describe("Null for a removed entry."),
  by: z.string().describe("A person's email, or service-account:id."),
  at: z.string().describe("ISO 8601."),
};

export const change = z.object(changeFields).meta({ id: "Change" });

export const version = z.string().describe("Renewed every time the draft is stored.");

export const placedDraft = z
  .object({ ...changeFields, version, stored: z.int().describe("Orders drafts with the same at.") })
  .meta({ id: "PlacedDraft" });

/** A draft as the person who sends it, or asked for the preview, saw it. */
export const seenDraft = z
  .object({ ref: z.string().max(300), version: z.string().max(100).describe("The draft's version when they saw it.") })
  .meta({ id: "SeenDraft" });

export const note = z.string().max(2000);

export const movePins = z
  .array(z.object({ project: z.string(), source: z.string() }))
  .optional()
  .describe("Pinned content sources whose pin moves to the release this makes.");

const requestStatus = openCodes(["pending", "approved", "changes", "withdrawn", "closed"], {
  pending: "Waits for a publisher.",
  approved: "Published.",
  changes: "Sent back for changes.",
  withdrawn: "Taken back by whoever asked.",
  closed: "A publish removed everything it changes.",
});

export const requestFields = {
  id: z.string(),
  by: z.string().describe("A person's email, or service-account:id."),
  at: z.string(),
  note: z.string(),
  status: requestStatus,
  settledBy: z.string().nullable(),
  settledAt: z.string().nullable(),
  comment: z.string().describe("The publisher's reply, or why a publish closed it."),
  preview: z.string().describe("The fingerprint of what it would publish when it was made."),
};

const layerMark = z
  .object({
    drafts: z.int(),
    mark: z.string().describe("Changes with any change to the layer's drafts."),
    moved: z.string().optional().describe("The mark of drafts in other layers whose published entry is in this one."),
    flags: z
      .int()
      .optional()
      .describe("How many review flags its entries have, if any. Under one publish number, another count means someone cleared one."),
  })
  .meta({ id: "LayerMark" });

export const marks = {
  publish: z.int().describe("The last publish's number."),
  layers: z.record(z.string(), layerMark).describe("By project:source:locale. A layer that isn't listed has no drafts and no flags."),
};

export const sourcesWithEntries = z
  .array(z.string())
  .describe("The content sources with entries of their own, as project:source, with the drafts applied.");

export const reviews = z.array(
  z.object({
    ref: z.string(),
    reason: openCodes(["changed", "unmatched"], {
      changed: "What it overrides changed.",
      unmatched: "Nothing below links to it any more.",
    }),
    at: z.string(),
  }),
);
